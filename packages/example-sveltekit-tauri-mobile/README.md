# Gau with SvelteKit and Tauri on Android

The app opens the system browser to sign in. The OAuth provider redirects to the SvelteKit server, which sends the browser back to `gau://oauth/callback`. The app exchanges the one-time code for a session.

## Run on a device

Install the [Tauri Android prerequisites](https://v2.tauri.app/start/prerequisites/#android), [build the workspace](../../README.md#examples), and copy `.env.example` to `.env` in this directory.

- Set `AUTH_SECRET` to a random secret of at least 32 bytes.
- Set `TURSO_DB_URL=file:local.db` and leave `TURSO_AUTH_TOKEN` empty for local SQLite, or provide a Turso development database URL and token.
- Set `PUBLIC_API_URL=http://localhost:1420/api/auth` and add your GitHub OAuth credentials. Register `http://localhost:1420/api/auth/callback/github` in GitHub.

Connect your device with USB debugging enabled. From this directory, create the tables, forward the dev server ports and start the app:

```sh
bun run db:push
adb reverse tcp:1420 tcp:1420
adb reverse tcp:1430 tcp:1430
bun run tauri android dev
```

Repeat the `adb reverse` commands after reconnecting the device. If you use `--host` instead of USB forwarding, use the computer's LAN address in both `PUBLIC_API_URL` and the GitHub callback. Google requires localhost or a registered domain. If the WebView runs on another origin, add its exact origin, including the port, to `trustedOrigins` in [the server configuration](src/lib/server/auth.ts).

## Packaged apps

Use a hosted SvelteKit backend. Set `PUBLIC_API_URL=https://yourapp.com/api/auth` and register `https://yourapp.com/api/auth/callback/github` with GitHub. Replace `github` with `google` or `microsoft` for other providers. Keep `gau:` in `redirectSchemes` and the WebView's origin in `trustedOrigins`.

For desktop development, run `bun run tauri dev` with the same local setup, without the `adb` commands. To package the desktop app, run `bun run tauri build`.

## Sign an Android release

### 0. One‑time setup

- If you haven’t initialized Android yet:
  - `bun run tauri android init`
- Ensure Android toolchain is installed (Android Studio → SDK, Platform Tools, NDK).
- Ensure Rust targets are installed (at least arm64): `rustup target add aarch64-linux-android`
- You can use Android Studio’s bundled JDK `keytool` at `C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe`.

### 1. Create an upload keystore (Windows CMD)

```cmd
keytool -genkey -v -keystore %USERPROFILE%\upload-keystore.jks -storetype JKS -keyalg RSA -keysize 2048 -validity 10000 -alias upload
```

Do not commit this file.

### 2. Create `keystore.properties`

- File: `src-tauri/gen/android/keystore.properties`
- Content:

```txt
password=<password you entered when creating the keystore>
keyAlias=upload
storeFile=C:\\Users\\<your user>\\upload-keystore.jks
```

Keep this file private (do not commit it).

### 3. Configure Gradle to use the signing key

- File: `src-tauri/gen/android/app/build.gradle.kts`
  1. Add import at the top:

     ```kotlin
     import java.io.FileInputStream
     ```

  2. Add a `signingConfigs` block before `buildTypes`:

     ```kotlin
     signingConfigs {
         create("release") {
             val keystorePropertiesFile = rootProject.file("keystore.properties")
             val keystoreProperties = Properties()
             if (keystorePropertiesFile.exists()) {
                 keystoreProperties.load(FileInputStream(keystorePropertiesFile))
             }
             keyAlias = keystoreProperties["keyAlias"] as String
             keyPassword = keystoreProperties["password"] as String
             storeFile = file(keystoreProperties["storeFile"] as String)
             storePassword = keystoreProperties["password"] as String
         }
     }
     ```

  3. Point `buildTypes.release` to the signing config:

     ```kotlin
     buildTypes {
         getByName("release") {
             signingConfig = signingConfigs.getByName("release")
         }
     }
     ```

### 4. Build signed release

- Signed APK (default):

```cmd
bun run tauri android build --apk
```

- Play Store bundle (AAB):

```cmd
bun run tauri android build --aab
```

Outputs (typical Gradle locations):

- APK: `src-tauri/gen/android/app/build/outputs/apk/release/app-release.apk`
- AAB: `src-tauri/gen/android/app/build/outputs/bundle/release/app-release.aab`

For Play Console, upload the AAB. If you use Google Play App Signing, `upload-keystore.jks` is your upload key.

Android Code Signing (Tauri): <https://v2.tauri.app/distribute/sign/android/>
