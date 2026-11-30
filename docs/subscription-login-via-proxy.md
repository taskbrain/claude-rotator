# 案④: サブスクリプションのログインのままプロキシを通す（試験用）

Claude Code を **claude.ai のログイン（サブスクリプション）** で起動し、推論の要求だけを
claude-rotator のプロキシ（`ANTHROPIC_BASE_URL`）へ送る形。`ANTHROPIC_AUTH_TOKEN` は渡さない。
公式: <https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways>

- ログインは本番と別の設定フォルダ（`CLAUDE_CONFIG_DIR`、既定 `~/.claude-rotator-test-4`）に保存する。
  本番の `~/.claude` とそのログインには触れない。
- 推論はプロキシが選んだ口座で処理される（口座の共有はそのまま）。
- 起動: `scripts/launch-subscription-via-proxy.sh`（`check` / `login` / `proxy` / `direct` / `settings-json`）。
  **macOS 専用**（Keychain の `security`、`nc -G`、`stat -f` を使う）。
- 設定フォルダは、まだ無い部分も含めて実体のパスを確かめ、本番の `~/.claude`・`~/.config/claude-rotator`・`~/.config`・`~` を
  指すときは止める（シンボリックリンク経由・`.`・`..` を含むパス、大文字小文字だけが違う綴りも止める）。

## 入力欄の下の表示（statusLine）

### A. statusLine だけを渡す（このPRで実装）

別の設定フォルダでは `~/.claude/settings.json` が読まれないので、そのままでは入力欄の下の行が出ない。
`proxy` で起動するとき、スクリプトが `--settings '{"statusLine":{...}}'` で **statusLine だけ** を渡す
（公式: <https://code.claude.com/docs/en/cli-reference> の `--settings`）。

- 既定のコマンド: `~/.claude/statusline.sh` があれば `bash $HOME/.claude/statusline.sh`。
  `CLAUDE_ROTATOR_STATUSLINE_COMMAND` で変えられる。空文字にすると渡さない。
- 本番の `~/.claude/settings.json` を丸ごと渡すことはしない。`env` に `ANTHROPIC_AUTH_TOKEN` などがあり、
  渡すと API キーでの利用に戻ってしまうため。
- 呼び出し側の `--settings` は受け付けない（どのモードでも止める）。任意の設定ファイルから API キー系の `env` や
  `apiKeyHelper` を持ち込めてしまうため。
- 渡す JSON は `launch-subscription-via-proxy.sh settings-json` で確かめられる（起動しない）。

### B. セッションごとの口座（このPRで実装）

今の statusline は `GET /internal/status` の `currentAccount`（プロキシ全体の「今の口座」）を出している。
セッションを固定している（sessionAffinity `on`）と、これはそのセッションを処理した口座と一致しないことがある。

- プロキシに読むだけの `GET /internal/session/<sid>[?family=<系統>]` を追加した。
  - `sid` は proxy 行の `sid=` と同じ「セッション鍵（`x-claude-code-session-id`）の SHA-256 先頭12桁」。
  - 返す値: `session.lastSent`（前の要求を実際に送った口座）、`session.bound`（固定先）、`session.detour`（迂回先）。
    それぞれ `{ id, name, status, quota }`。`quota` は `/internal/status` の口座と同じ形。
  - 表に無い・期限切れ・セッション固定が `off` のときは `session: null`（200）。形の違う `sid` は 400。
  - セッション固定の表は書き換えない（期限切れの行も落とさない）。口座の値は `/internal/status` と同じ `getStatus()` で
    読むため、台帳には `/internal/status` を読んだときと同じ更新（過ぎた停止期限の解除などの整理、それに伴うイベントの記録、
    回復確認が有効なときの時計の観測）が起きる。
  - `GET` 以外はプロキシの中で 405 を返し、上流へは送らない（絶対 URI 形式の要求も同じ）。
- `GET /internal/health` に `features: ["session-status"]` を足した。
  古い版は `/internal/session/` を知らず、その要求を上流へ転送してしまうので、使う側はこれを先に確かめる。
- `scripts/statusline-session-account.sh`: statusLine の stdin（公式 <https://code.claude.com/docs/en/statusline> の
  `session_id`・`model.id`）から `sid` を作り、上の口を読んで5行（口座名・7d%・7d の戻る時刻・Fable週%・その戻る時刻）を出す。
  取れなければ何も出さず終了コード 1。
  - 接続先は `http://127.0.0.1:<数値>` か `http://localhost:<数値>` だけ（`@`・パス・クエリ・断片を含む値は止める）。
    `curl --noproxy '*'` で、環境のプロキシ設定を経由しない。
  - Fable の週枠はキーが `fable` のものだけを読む（今の `~/.claude/statusline.sh` と同じ）。別名のキーは表示しない。

### 個人の `~/.claude/statusline.sh` への反映案（このPRでは変えていない）

`~/.claude/statusline.sh` はリポジトリの外の個人のファイルなので、このPRでは変えていない。反映する場合の案:

1. `/internal/status` から5つの値を読んだ直後に、セッションごとの値で上書きする。

   ```bash
   SESSION_FIELDS=$(printf '%s' "$input" | bash /path/to/claude-rotator/scripts/statusline-session-account.sh 2>/dev/null)
   if [[ -n "$SESSION_FIELDS" ]]; then
     { read -r R_ACCOUNT; read -r SEVEN_PCT; read -r SEVEN_RESET; read -r FABLE_PCT; read -r FABLE_RESET; } <<< "$SESSION_FIELDS"
   fi
   ```

2. 設定フォルダを見ている所を `CLAUDE_CONFIG_DIR` に合わせる。
   - `"$HOME/.claude/sessions/..."` → `"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/..."`（セッション名を読む所）
   - `"$HOME/.claude.json"` → `"${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"`（プロキシが落ちたときのログイン名）

1 は、プロキシをこのPRの版へ入れ替えた**後**に行う（先に行っても `features` を見て問い合わせないので害はないが、効かない）。

## 上流 429 の扱い（このPRで変更）

上流の 429 に `anthropic-ratelimit-*` ヘッダが1つも無いときは、口座を一時停止（`markRateLimited`）にせず、
応答をそのまま返す。ログに `rate-limit-hold-skipped ... reason=no-ratelimit-headers` を1行出す。
proxy 行の `outcome=rate-limit-passthrough` と usage-events の `outcome` の語は変えない。

経緯: 2026-11-30、案④で起動した Claude Code の最初の要求が、`anthropic-ratelimit-unified-*` の無い 429 を受けた
（再送なし）。従来の処理で受けた口座が約60秒止まり、その口座に固定されていた多数のセッションが
別の口座へ一時的に移ってキャッシュを作り直した。
観測できたのは unified 系の枠ヘッダが無かったことまでで、`anthropic-ratelimit-requests-*` などほかの枠ヘッダの有無は
記録されていない。それらが付いていた場合は、この変更の後も従来どおり一時停止になる。
再発したときは、値や本文を記録せず、`anthropic-ratelimit-` で始まるヘッダ名があったかどうかを確かめる。

ヘッダが1つでもある 429 は従来どおり（`quota-retry`・Fable の確認・一時停止）。

次の3つは、この変更の対象外（従来どおり）:

- **Fable の要求**: Fable の枠切れの 429 は枠ヘッダを持たないことがあるため、枠ヘッダが無くても同じ口座の利用量で
  確かめる。利用量が枯渇を示したときだけ別口座へ1回再送し、示さなければ口座を止めずに元の 429 を返す。
- **回復の探り**（その系統で通常の割り当てに選べる口座が無いとき、止まっている口座が戻ったかを確かめる要求）: 429 は枠ヘッダの有無にかかわらず「まだ戻っていない」として
  停止を保つ。
- **全口座が使えないとき**の 429→529/403 の書き換え（`degrade`）は台帳の状態で決まるので、枠ヘッダの有無では変えない。

残る危険: 口座全体の事情で枠ヘッダの無い 429 が続く場合、その口座に固定されたセッションは同じ口座で 429 を受け続ける
（枠ヘッダ付きの 429 と、利用量のポーリングによる枠切れの検知は従来どおり効く）。本番反映の後は
`rate-limit-hold-skipped` の行を口座ごとに数えて見張る。戻すときは、前の版のプロキシへ入れ替える（設定の切り替えは無い）。
