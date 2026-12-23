const COMMANDS: &[&str] = &[
    "chatgpt_prepare",
    "chatgpt_sign_in",
    "chatgpt_list_accounts",
    "chatgpt_sign_out",
    "chatgpt_reset",
    "chatgpt_cancel",
    "chatgpt_fetch",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
