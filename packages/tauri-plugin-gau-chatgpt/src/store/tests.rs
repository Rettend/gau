use std::{
    process::{Command, Stdio},
    sync::atomic::Ordering,
};

use super::test_keys::{directory, TestKeys};
use super::*;
use crate::models::{Account, Identity, StoredAccount};

fn state() -> ConnectionState {
    ConnectionState {
        version: 1,
        host_id: format!("urn:uuid:{}", uuid::Uuid::new_v4()),
        accounts: vec![StoredAccount {
            account: Account {
                id: uuid::Uuid::new_v4().to_string(),
                client_id: "registration-secret".into(),
                identity: Identity {
                    issuer: "https://auth.openai.com".into(),
                    subject: "subject-secret".into(),
                    email: Some("private@example.com".into()),
                    email_verified: Some(true),
                    name: None,
                    picture: None,
                },
                scopes: vec!["resource.invoke".into(), "chatgpt.tokens.use.direct".into()],
                status: AccountStatus::Ready,
                created_at: 1000,
                updated_at: 1000,
            },
            redirect_uri: "http://127.0.0.1:12345/auth/callback".into(),
            revision: 1,
            credentials: Some(Credentials {
                access_token: Some("access-secret".into()),
                refresh_token: Some("refresh-secret".into()),
                id_token: Some("id-secret".into()),
                expires_at: Some(5000),
                refresh_after: None,
                scopes: vec!["resource.invoke".into(), "chatgpt.tokens.use.direct".into()],
            }),
            pending_refresh: None,
        }],
    }
}

fn setup() -> (tempfile::TempDir, Store, Arc<TestKeys>) {
    let directory = directory();
    let keys = Arc::new(TestKeys::default());
    let store = Store::with_keys(
        directory.path().to_path_buf(),
        "dev.test.app".into(),
        keys.clone(),
    )
    .unwrap();
    (directory, store, keys)
}

#[tokio::test]
async fn initialization_is_lazy_and_empty_reads_do_not_prompt() {
    let (directory, store, keys) = setup();
    assert_eq!(keys.reads.load(Ordering::SeqCst), 0);
    assert!(store
        .lock(None)
        .await
        .unwrap()
        .read()
        .await
        .unwrap()
        .is_none());
    assert_eq!(keys.reads.load(Ordering::SeqCst), 0);
    assert_eq!(keys.writes.load(Ordering::SeqCst), 0);
    assert!(directory.path().join(LOCK_FILE).is_file());
}

#[tokio::test]
async fn encrypted_atomic_roundtrip_uses_fresh_nonces_and_no_plaintext_secrets() {
    let (directory, store, keys) = setup();
    let locked = store.lock(None).await.unwrap();
    let initial = state();
    locked.write(&initial).await.unwrap();
    let first = fs::read(directory.path().join(STATE_FILE)).unwrap();
    let text = std::str::from_utf8(&first).unwrap();
    for secret in [
        "access-secret",
        "refresh-secret",
        "id-secret",
        "subject-secret",
        "private@example.com",
        &initial.host_id,
    ] {
        assert!(!text.contains(secret));
    }
    let restored = locked.read().await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&restored).unwrap(),
        serde_json::to_value(&initial).unwrap()
    );
    locked.write(&initial).await.unwrap();
    let second = fs::read(directory.path().join(STATE_FILE)).unwrap();
    assert_ne!(first, second);
    assert_eq!(keys.writes.load(Ordering::SeqCst), 1);
    assert!(fs::read_dir(directory.path()).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".gau-")));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(directory.path().join(STATE_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(directory.path().join(LOCK_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}

// Version 1.7 saved rotated tokens next to the old ones until it had checked them.
#[tokio::test]
async fn rotated_tokens_saved_by_version_1_7_replace_the_old_ones() {
    for rejected in [false, true] {
        for same_account in [true, false] {
            let (directory, store, keys) = setup();
            let locked = store.lock(None).await.unwrap();
            let original = state();
            locked.write(&original).await.unwrap();
            let id_token = format!(
                "e30.{}.signature",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                    serde_json::json!({
                        "iss": "https://auth.openai.com",
                        "sub": if same_account { "subject-secret" } else { "another-subject" },
                        "aud": "registration-secret",
                        "name": "New name",
                    })
                    .to_string()
                )
            );
            let mut saved = serde_json::to_value(&original).unwrap();
            let account = &mut saved["accounts"][0];
            account["pendingRefresh"] = serde_json::json!({
                "candidate": {
                    "clientId": "registration-secret",
                    "credentials": {
                        "accessToken": "pending-access-secret",
                        "refreshToken": "pending-refresh-secret",
                        "idToken": id_token,
                        "expiresAt": 6000,
                        "refreshAfter": null,
                        "scopes": ["resource.invoke", "chatgpt.tokens.use.direct"],
                    },
                    "receivedAt": 2000,
                    "idTokenReplaced": true,
                },
                "rejected": rejected,
            });
            if rejected {
                account["account"]["status"] = "reauth-required".into();
            }
            let key = keys.key.lock().unwrap().unwrap();
            fs::write(
                directory.path().join(STATE_FILE),
                encrypt("dev.test.app", &key, &saved).unwrap(),
            )
            .unwrap();

            let restored = locked.read().await.unwrap().unwrap();
            let stored = &restored.accounts[0];
            assert_eq!(stored.account.id, original.accounts[0].account.id);
            if same_account {
                assert_eq!(stored.account.status, AccountStatus::Ready);
                assert_eq!(stored.account.identity.name.as_deref(), Some("New name"));
                assert_eq!(stored.refresh_token(), Some("pending-refresh-secret"));
            } else {
                assert_eq!(stored.account.status, AccountStatus::ReauthRequired);
                assert!(stored.credentials.is_none());
            }
            locked.write(&restored).await.unwrap();
            assert_eq!(
                serde_json::to_value(locked.read().await.unwrap().unwrap()).unwrap(),
                serde_json::to_value(&restored).unwrap()
            );
        }
    }
}

#[tokio::test]
async fn key_creation_is_serialized_across_independent_instances() {
    let (directory, first, keys) = setup();
    let second = Store::with_keys(
        directory.path().to_path_buf(),
        "dev.test.app".into(),
        keys.clone(),
    )
    .unwrap();
    let initialize = |store: Store| async move {
        let locked = store.lock(None).await.unwrap();
        match locked.read().await.unwrap() {
            Some(state) => state.host_id,
            None => {
                let state = state();
                locked.write(&state).await.unwrap();
                state.host_id
            }
        }
    };
    let (first, second) = tokio::join!(initialize(first), initialize(second));
    assert_eq!(first, second);
    assert_eq!(keys.writes.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn missing_key_never_replaces_existing_ciphertext_or_generates_a_new_key() {
    let (directory, store, keys) = setup();
    let locked = store.lock(None).await.unwrap();
    let state = state();
    locked.write(&state).await.unwrap();
    let before = fs::read(directory.path().join(STATE_FILE)).unwrap();
    *keys.key.lock().unwrap() = None;
    assert_eq!(locked.read().await.err().unwrap().code, "store_unreadable");
    assert_eq!(
        locked.write(&state).await.err().unwrap().code,
        "store_unreadable"
    );
    assert_eq!(keys.writes.load(Ordering::SeqCst), 1);
    assert_eq!(before, fs::read(directory.path().join(STATE_FILE)).unwrap());
}

#[tokio::test]
async fn unavailable_keystore_fails_closed_without_a_plaintext_file() {
    let (directory, store, keys) = setup();
    keys.fail.store(true, Ordering::SeqCst);
    assert_eq!(
        store
            .lock(None)
            .await
            .unwrap()
            .write(&state())
            .await
            .err()
            .unwrap()
            .code,
        "keystore_unavailable"
    );
    assert!(!directory.path().join(STATE_FILE).exists());
}

#[tokio::test]
async fn tampering_and_app_namespace_mismatch_fail_without_reset() {
    let (directory, store, keys) = setup();
    let state = state();
    let locked = store.lock(None).await.unwrap();
    locked.write(&state).await.unwrap();
    drop(locked);
    let different =
        Store::with_keys(directory.path().to_path_buf(), "another.app".into(), keys).unwrap();
    assert_eq!(
        different
            .lock(None)
            .await
            .unwrap()
            .read()
            .await
            .err()
            .unwrap()
            .code,
        "store_unreadable"
    );
    let path = directory.path().join(STATE_FILE);
    let mut envelope: Envelope = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let mut ciphertext = STANDARD.decode(&envelope.ciphertext).unwrap();
    ciphertext[0] ^= 1;
    envelope.ciphertext = STANDARD.encode(ciphertext);
    let corrupted = serde_json::to_vec(&envelope).unwrap();
    fs::write(&path, &corrupted).unwrap();
    let locked = store.lock(None).await.unwrap();
    assert_eq!(locked.read().await.err().unwrap().code, "store_unreadable");
    assert_eq!(
        locked.write(&state).await.err().unwrap().code,
        "store_unreadable"
    );
    assert_eq!(fs::read(&path).unwrap(), corrupted);
}

#[tokio::test]
async fn oversized_files_and_invalid_state_are_rejected() {
    let (directory, store, _) = setup();
    let locked = store.lock(None).await.unwrap();
    let mut corrupt = state();
    corrupt.accounts.push(corrupt.accounts[0].clone());
    corrupt.accounts[1].account.id = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        locked.write(&corrupt).await.err().unwrap().code,
        "invalid_store"
    );
    locked.write(&state()).await.unwrap();
    let file = OpenOptions::new()
        .write(true)
        .open(directory.path().join(STATE_FILE))
        .unwrap();
    file.set_len(MAX_BYTES + 1).unwrap();
    assert_eq!(locked.read().await.err().unwrap().code, "store_unreadable");
}

#[tokio::test]
async fn replacement_never_exposes_a_partial_file_to_readers() {
    let (directory, store, _) = setup();
    let locked = store.lock(None).await.unwrap();
    let mut state = state();
    locked.write(&state).await.unwrap();
    let path = directory.path().join(STATE_FILE);
    let reader = tokio::task::spawn_blocking(move || {
        for _ in 0..300 {
            let bytes = fs::read(&path).unwrap();
            let envelope: Envelope = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(envelope.schema, SCHEMA);
            assert!(!envelope.ciphertext.is_empty());
            std::thread::sleep(Duration::from_millis(1));
        }
    });
    let mut outcome = Ok(());
    for _ in 0..25 {
        state.accounts[0].revision += 1;
        outcome = locked.write(&state).await;
        if outcome.is_err() {
            break;
        }
    }
    reader.await.unwrap();
    outcome.unwrap();
}

#[tokio::test]
async fn canceled_lock_wait_leaves_the_lock_usable() {
    let (_directory, store, _) = setup();
    let locked = store.lock(None).await.unwrap();
    let cancel = CancellationToken::new();
    let pending = store.lock(Some(cancel.clone()));
    tokio::pin!(pending);
    tokio::select! {
        _ = &mut pending => panic!("a second holder acquired the lock"),
        _ = tokio::time::sleep(Duration::from_millis(50)) => cancel.cancel(),
    }
    assert_eq!(pending.await.err().unwrap().code, "cancelled");
    drop(locked);
    store.lock(None).await.unwrap();
}

// A subprocess fixture exercises real OS lock cleanup after process death, not
// an age/PID-based stale-lock heuristic. No credentials or real keyring are used.
#[test]
fn lock_child() {
    let Some(directory) = std::env::var_os("GAU_TEST_LOCK_CHILD") else {
        return;
    };
    let directory = PathBuf::from(directory);
    let lock = open_lock(&directory.join(LOCK_FILE)).unwrap();
    FileExt::lock_exclusive(&lock).unwrap();
    fs::write(directory.join("child-ready"), b"ready").unwrap();
    std::thread::sleep(Duration::from_secs(60));
}

#[tokio::test]
async fn process_death_releases_an_os_lock() {
    struct ChildGuard(std::process::Child);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let (directory, store, _) = setup();
    let mut child = ChildGuard(
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "store::tests::lock_child", "--nocapture"])
            .env("GAU_TEST_LOCK_CHILD", directory.path())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    for _ in 0..500 {
        if directory.path().join("child-ready").exists() {
            break;
        }
        if child.0.try_wait().unwrap().is_some() {
            panic!("lock child exited before acquiring the lock");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(directory.path().join("child-ready").exists());
    let cancel = CancellationToken::new();
    let waiter = store.lock(Some(cancel.clone()));
    tokio::pin!(waiter);
    tokio::select! {
        _ = &mut waiter => panic!("cross-process exclusion failed"),
        _ = tokio::time::sleep(Duration::from_millis(50)) => cancel.cancel(),
    }
    assert_eq!(waiter.await.err().unwrap().code, "cancelled");
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    store.lock(None).await.unwrap();
}

#[tokio::test]
async fn missing_store_folders_are_created() {
    let (root, _, keys) = setup();
    let directory = root.path().join("app/gau/chatgpt");
    let store = Store::with_keys(directory.clone(), "dev.test.app".into(), keys.clone()).unwrap();
    let locked = store.lock(None).await.unwrap();
    locked.write(&state()).await.unwrap();
    assert!(directory.join(STATE_FILE).is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let mode = fs::metadata(&directory).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        drop(locked);
        let alias = root.path().join("alias");
        symlink(root.path().join("app"), &alias).unwrap();
        let store =
            Store::with_keys(alias.join("gau/chatgpt"), "dev.test.app".into(), keys).unwrap();
        let locked = store.lock(None).await.unwrap();
        assert!(locked.read().await.unwrap().is_some());
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
#[tokio::test]
#[ignore = "requires an unlocked desktop OS credential store; creates only a unique test credential"]
async fn native_keyring_and_encrypted_store_roundtrip() {
    struct Cleanup(keyring::Entry);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = self.0.delete_credential();
        }
    }
    let unique = uuid::Uuid::new_v4();
    let app_id = format!("dev.gau.test.{unique}");
    let provider = Arc::new(OsKeyProvider {
        service: format!("{app_id}/gau"),
        account: format!("test-{unique}"),
    });
    let cleanup = Cleanup(provider.entry().unwrap());
    let mut expected = Zeroizing::new([0; 32]);
    OsRng.fill_bytes(expected.as_mut());
    provider.set(&expected).unwrap();
    assert_eq!(provider.get().unwrap().unwrap().as_ref(), expected.as_ref());
    let directory = directory();
    let store = Store::with_keys(directory.path().to_path_buf(), app_id, provider).unwrap();
    let locked = store.lock(None).await.unwrap();
    let initial = state();
    locked.write(&initial).await.unwrap();
    let restored = locked.read().await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(initial).unwrap(),
        serde_json::to_value(restored).unwrap()
    );
    let bytes = fs::read(directory.path().join(STATE_FILE)).unwrap();
    assert!(!std::str::from_utf8(&bytes)
        .unwrap()
        .contains("access-secret"));
    // Assert cleanup explicitly; Drop also attempts it if an assertion panics.
    cleanup.0.delete_credential().unwrap();
}

#[tokio::test]
async fn reset_deletes_an_unreadable_store_and_its_key_so_a_new_one_can_be_written() {
    let (directory, store, keys) = setup();
    let path = directory.path().join(STATE_FILE);
    let locked = store.lock(None).await.unwrap();
    // Resetting an empty store succeeds.
    locked.reset().await.unwrap();
    locked.write(&state()).await.unwrap();
    fs::write(&path, b"not a store").unwrap();
    assert_eq!(locked.read().await.err().unwrap().code, "store_unreadable");
    locked.reset().await.unwrap();
    assert!(!path.exists());
    assert!(keys.key.lock().unwrap().is_none());
    assert!(locked.read().await.unwrap().is_none());
    let replacement = state();
    locked.write(&replacement).await.unwrap();
    assert_eq!(
        locked.read().await.unwrap().unwrap().host_id,
        replacement.host_id
    );

    // A lost key is also recovered by a reset.
    *keys.key.lock().unwrap() = None;
    assert_eq!(locked.read().await.err().unwrap().code, "store_unreadable");
    locked.reset().await.unwrap();
    assert!(locked.read().await.unwrap().is_none());

    // An unavailable credential store is reported, not treated as reset.
    locked.write(&state()).await.unwrap();
    keys.fail.store(true, Ordering::SeqCst);
    assert_eq!(
        locked.reset().await.err().unwrap().code,
        "keystore_unavailable"
    );
}

#[test]
fn lock_wait_outlasts_a_refresh_holding_the_lock() {
    assert!(LOCK_TIMEOUT >= crate::protocol::REQUEST_TIMEOUT * 2);
}
