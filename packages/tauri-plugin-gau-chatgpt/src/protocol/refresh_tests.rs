use super::*;
use crate::{
    connection::ChatGPTConnection,
    models::ConnectionState,
    store::{
        test_keys::{directory, TestKeys},
        Store,
    },
};

struct Context {
    server: Server,
    _directory: tempfile::TempDir,
    store: Store,
    connection: ChatGPTConnection,
    account_id: String,
}

impl Context {
    async fn new() -> Self {
        let server = Server::start().await;
        let directory = directory();
        let store = Store::with_keys(
            directory.path().to_path_buf(),
            "dev.protocol.rotation.test".into(),
            Arc::new(TestKeys::default()),
        )
        .unwrap();
        let mut account = signed_in(&server.provider()).await;
        account.credentials.as_mut().unwrap().expires_at = Some(now_ms().unwrap() + 30_000);
        let account_id = account.account.id.clone();
        store
            .lock(None)
            .await
            .unwrap()
            .write(&ConnectionState {
                version: 1,
                host_id: attempt().host_id,
                accounts: vec![account],
            })
            .await
            .unwrap();
        server.fixture.lock().await.refresh_claims = Some(json!({"name": "Updated account"}));
        // A new provider has no cached signing keys, like an app that was just started.
        let connection =
            ChatGPTConnection::with_provider(store.clone(), Arc::new(server.provider()));
        Self {
            server,
            _directory: directory,
            store,
            connection,
            account_id,
        }
    }

    async fn account(&self) -> StoredAccount {
        let locked = self.store.lock(None).await.unwrap();
        locked.read().await.unwrap().unwrap().accounts.remove(0)
    }

    async fn access_token(&self) -> Result<String> {
        self.connection.get_access_token(&self.account_id).await
    }

    /// The refresh tokens sent to OpenAI, in order.
    async fn redeemed(&self) -> Vec<String> {
        let fixture = self.server.fixture.lock().await;
        fixture
            .requests
            .iter()
            .filter_map(|request| request.form.get("refresh_token").cloned())
            .collect()
    }
}

#[tokio::test]
async fn refresh_works_with_a_wrong_device_clock_and_unreachable_signing_keys() {
    let now = now_ms().unwrap() / 1000;
    for claims in [
        json!({"name": "Updated account", "iat": now + 600, "nbf": now + 600}),
        json!({"name": "Updated account", "iat": now - 7200, "exp": now - 3600}),
        json!({"name": "Updated account", "nonce": "another-nonce"}),
    ] {
        let context = Context::new().await;
        let keys = context.server.request_count("/keys").await;
        {
            let mut fixture = context.server.fixture.lock().await;
            fixture.refresh_claims = Some(claims);
            fixture.discovery_status = 503;
            fixture.jwks_status = 503;
        }
        assert_eq!(
            context.access_token().await.unwrap(),
            "rotated-access-secret"
        );
        let account = context.account().await;
        assert_eq!(account.account.status, AccountStatus::Ready);
        assert_eq!(
            account.account.identity.name.as_deref(),
            Some("Updated account")
        );
        assert_eq!(account.refresh_token(), Some("rotated-refresh-secret"));
        assert_eq!(context.server.request_count("/keys").await, keys);
    }
}

#[tokio::test]
async fn refresh_for_another_account_is_rejected_and_requires_signing_in_again() {
    for claims in [
        json!({"sub": "different-subject"}),
        json!({"iss": "https://attacker.example"}),
        json!({"aud": "different-registration"}),
    ] {
        let context = Context::new().await;
        context.server.fixture.lock().await.refresh_claims = Some(claims);
        assert_error(context.access_token().await, "identity_mismatch");
        let account = context.account().await;
        assert_eq!(account.account.status, AccountStatus::ReauthRequired);
        assert_eq!(
            account.account.identity.name.as_deref(),
            Some("Test account")
        );
        assert!(account.credentials.is_none());
        assert_error(context.access_token().await, "reauth_required");
        assert_eq!(context.redeemed().await, ["refresh-secret"]);
    }
}

#[tokio::test]
async fn refresh_without_a_readable_id_token_keeps_the_saved_one() {
    for id_token in [
        None,
        Some(json!("")),
        Some(json!("unreadable")),
        Some(json!(1)),
    ] {
        let context = Context::new().await;
        let before = context.account().await;
        {
            let mut fixture = context.server.fixture.lock().await;
            match id_token {
                Some(id_token) => fixture.refresh_fields = json!({ "id_token": id_token }),
                None => fixture.refresh_claims = None,
            }
        }
        assert_eq!(
            context.access_token().await.unwrap(),
            "rotated-access-secret"
        );
        let account = context.account().await;
        assert_eq!(account.refresh_token(), Some("rotated-refresh-secret"));
        assert_eq!(
            account.credentials.unwrap().id_token,
            before.credentials.unwrap().id_token
        );
        assert_eq!(
            account.account.identity.name.as_deref(),
            Some("Test account")
        );
    }
}

#[tokio::test]
async fn an_unusable_response_keeps_the_account_and_any_new_refresh_token() {
    for (status, fields, body, code, next) in [
        (
            200,
            json!({"access_token": 123}),
            None,
            "invalid_token_response",
            "rotated-refresh-secret",
        ),
        (
            200,
            json!({"access_token": 123, "refresh_token": " unusable "}),
            None,
            "invalid_token_response",
            "refresh-secret",
        ),
        (
            200,
            json!({}),
            Some("<html>private refresh-secret</html>"),
            "invalid_token_response",
            "refresh-secret",
        ),
        (
            500,
            json!({}),
            Some("<html>private refresh-secret</html>"),
            "token_request_failed",
            "refresh-secret",
        ),
    ] {
        let context = Context::new().await;
        {
            let mut fixture = context.server.fixture.lock().await;
            fixture.refresh_status = status;
            fixture.refresh_fields = fields;
            fixture.refresh_body = body.map(str::to_owned);
        }
        assert_error(context.access_token().await, code);
        let account = context.account().await;
        assert_eq!(account.account.status, AccountStatus::Ready);
        assert_eq!(account.refresh_token(), Some(next));
        {
            let mut fixture = context.server.fixture.lock().await;
            fixture.refresh_status = 200;
            fixture.refresh_fields = json!({});
            fixture.refresh_body = None;
        }
        assert_eq!(
            context.access_token().await.unwrap(),
            "rotated-access-secret"
        );
        assert_eq!(context.redeemed().await, ["refresh-secret", next]);
    }
}
