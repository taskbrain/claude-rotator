# 案④: サブスクリプションのログインのままプロキシを通す（試験用）

Claude Code を **claude.ai のログイン（サブスクリプション）** で起動し、推論の要求だけを
claude-rotator のプロキシ（`ANTHROPIC_BASE_URL`）へ送る形。`ANTHROPIC_AUTH_TOKEN` は渡さない。
公式: <https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways>

- ログインは本番と別の設定フォルダ（`CLAUDE_CONFIG_DIR`、既定 `~/.claude-rotator-test-4`）に保存する。
  本番の `~/.claude` とそのログインには触れない。
- 推論はプロキシが選んだ口座で処理される（口座の共有はそのまま）。
- 起動: `scripts/launch-subscription-via-proxy.sh`（`check` / `login` / `proxy` / `direct` / `standard` / `settings-json`）。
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

### 同じ口座で続いたときの上限（`src/unattributed-rate-limit.js`）

1回では止めないが、同じ口座で成功を挟まず続くときは口座側の事情とみなし、短く止める。

- 数えるもの: 通常の割り当ての `POST /v1/messages` で返った、枠ヘッダの無い上流 429（口座ごと、プロキシのメモリ内。保存しない）。
  論理要求の最初の送信だけを数え、内部の再送（トークン更新後の再送、別口座への再送）・回復の探り・利用量のポーリングは数えない。
  口座が別の系統の枠だけ切れている（例: Fable の週枠切れで、Fable 以外の要求は割り当てられる）ときも数える。
  Fable の照会を待ってから数える 429 も、429 の見出しを受け取った時刻と順序で数え、その後に同じ口座の 2xx があれば数えない。
- セッション: proxy 行の `sid=` と同じ値（`x-claude-code-session-id` などから作る）。`sessionAffinity.mode` が off でも区別する。
- 数え直し: 同じ口座の `/v1/messages` で 2xx が1件あれば0に戻す（回復の探りや、使えない口座への実送信の 2xx も含む）。
  直近180秒より古いものは数えない。
- 止める条件（どちらか）:
  - A（広がり）: 4回以上・2セッション以上（セッション ID の無い要求はまとめて1つ）・最初から最後まで5秒以上。
  - B（持続）: 6回以上・最初から最後まで60秒以上（セッション数は問わない）。
  - 同じ秒に重なる1セッションの起動直後の要求の束（2026-11-30 の事例）は、どちらにも当たらない。
- 止める秒数: retry-after（秒数か HTTP 日時。無ければ30秒）を10〜60秒に丸める。実際に止めた前回の解除から10分以内に
  再び成立したら倍にし、上限は300秒。observe の判定や、止めなかった判定は倍に使わない。
- 割り当てと同じ系統（日付付きの Fable id も Fable）でほかに使える口座が無いときは止めない。
  既に別の理由で使えない口座（別系統の枠切れ・エラー・組織の拒否など）は止めない（`reason=already-unavailable`。
  一時停止で上書きするとエラーが期限で戻る・系統別の判定が先に効いて止まらないため。数えるのは続ける）。
  既にそれより長い一時停止があるときも短くしない（`reason=already-held`）。observe の行の `wouldHold=` にも同じ理由が出る。
- affinity・urgency・planQuota がどれも off の構成（従来の単一の現在口座）では、一時停止中は従来どおり今の口座へ送るので、
  on にしても送り先は移らない（枠ヘッダ付きの 429 の一時停止と同じ動き）。この上限は affinity か urgency が有効な構成向け。
- ログ: `rate-limit-hold-would-cap`（observe）、`rate-limit-hold-capped`（on で止めた）、
  `rate-limit-hold-cap-skipped ... reason=no-other-account`（on だがほかに口座が無い）。項目は
  `account= rule=A|B count= sessions= spanSec= holdSec=`。

#### 切り替え（mode）

`config.json` の `unattributedRateLimitCap.mode` で決める。`/internal/health` の `unattributedRateLimitCap` で今の値が読める。

| mode | 動き |
|---|---|
| `observe`（既定。鍵が無い・読めない値のときも） | 判定だけ記録して止めない（`rate-limit-hold-would-cap`） |
| `on` | 条件が成立したら止める |
| `off` | 数えない |

有効にする（別の承認を取ってから）:

```bash
# config.json に "unattributedRateLimitCap": { "mode": "on" } を足す（ほかの鍵は変えない）
curl -s -X POST http://127.0.0.1:37891/internal/reload
curl -s http://127.0.0.1:37891/internal/health | jq .unattributedRateLimitCap   # "on"
```

戻す: 鍵を消す（または `"observe"`）→ `POST /internal/reload`。プロキシの再起動は要らない。
切り替えると `unattributed-rate-limit-cap mode=<新> previous=<前>` が1行出る。数えた途中の値・直前の停止の記録・Fable の照会の覚えと回数は口座の id ごとに持つので、reload（口座の作り直し）をまたいでも残る
（上流の口座が替わった・消えた id の分は捨てる。作り直す前の口座に遅れて届いた 429 は数えない）。プロキシの再起動では消える。

### Fable の利用量照会の上限（最初から有効）

- 同じ口座・同じトークンで、利用量が「枯渇でない」と示した結果を60秒（新しい照会が始まっていて採れなかった結果は覚えない。判定は台帳用に丸める前の利用量で行う。Fable に当たる枠が無い・どれかの利用率が読めない・共有の枠（5時間・7日）に利用率が無いか使い切っている・枠の一覧が空など判定できない結果は、失敗と同じ30秒だけ覚える＝`reason=recent-undecided`。共有の枠の明示の null は「その枠が無い」として判定を妨げない）、照会の失敗・時間切れを30秒（reload で口座が作り直されて捨てた結果は覚えない）覚え、その間は照会せずに
  元の 429 を返す（上の上限の数には入れる）。トークンが替われば覚えた結果は使わない（メモリ内の鍵はトークンの指紋で、値そのものは持たない）。
- 新しい照会の開始は、口座ごとに直近1時間で12回まで。進行中の照会に合流するのは数えない。
  429 の見出しの時点と、実際に照会を始める時点の両方で確かめる。
- 照会しなかったときは `reactive-quota-confirmation ... result=skipped reason=recent-not-exhausted|recent-failure|recent-undecided|hourly-limit`。

## 普段の起動にする（standard）

`launch-subscription-via-proxy.sh standard` は、案④を普段の設定（`~/.claude`）のまま起動する。MCP・プラグイン・hooks・statusLine・claude.ai のコネクタの認証は、普段のものをそのまま使う。

- 段A（ファイルは変えない）: `standard` で起動する。起動時に `--settings '{"env":{"ANTHROPIC_AUTH_TOKEN":"","DISABLE_FEEDBACK_COMMAND":"1"}}'` を渡す。これで settings.json の env が入れるトークンをこのセッションだけ空にし、/feedback を止める。`CLAUDE_CONFIG_DIR` は外す。試験用フォルダの確かめはしない。`--settings` を呼び出し側から渡すことはできない。
- 合否の確かめ（段Bの前に必ず行う）:
  1. /status に「Claude Ultra account」などのサブスクリプションが出て、API Usage Billing が出ない。
  2. 小さなプロンプトを送ると、server.log に 200 が出て、口座は Rotator が選んだものになっている。
  3. /mcp に claude.ai のコネクタが出る。
  4. /feedback が無効になっている。
  5. このセッションの server.log の path を集計し直す。
- 段B: zsh の別名 `claude` を `standard` に向ける。戻すときは、元の別名の1行に戻す。プロキシ停止中・`--settings` を使うとき・`claude update` などは `command claude` を使う。
- `~/.claude/settings.json` の `ANTHROPIC_AUTH_TOKEN` は外さない。Rotator 本体は起動時と reload 時にこのキーの有無を読み、Claude Code の今のログインの資格を読んでよいか（allowLiveClaudeCodeCredentials）を決める（`src/cli.js` の `claudeLoginOverrideSource`）。値が起動時と変わると、/internal/reload は 409 になり、再起動が要る（`src/proxy-server.js`）。
- 規約上、Rotator が複数口座の資格を保管し差し替えることの位置づけは要確認（案④にしても変わらない）。
