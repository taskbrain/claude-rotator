#!/usr/bin/env bash
# statusline 用: このセッションを実際に処理した口座と、その口座の 7d・Fable 週の枠を出す。
#
# Claude Code が statusLine のコマンドへ渡す JSON（stdin）の session_id から、プロキシの proxy 行の
# sid= と同じ値（sha256 の先頭12桁）を作り、GET /internal/session/<sid> を読む（読むだけ）。
# 公式: https://code.claude.com/docs/en/statusline （stdin の session_id・model.id）
#
# 出力（成功時のみ・5行。~/.claude/statusline.sh の /internal/status 由来の5行と同じ並び）:
#   1 口座の表示名（名前が無ければ id）
#   2 7d の使用率（整数 %。不明なら空行）
#   3 7d の戻る時刻（Unix 秒。不明なら 0）
#   4 Fable 週の使用率（整数 %。不明なら空行）
#   5 Fable 週の戻る時刻（Unix 秒。不明なら 0）
# 表に無い・セッション固定が off・プロキシに届かない・jq が無いときは何も出さず終了コード 1
# （呼び出し側は従来どおり /internal/status の値を使う）。
#
# 環境変数:
#   ANTHROPIC_BASE_URL  未設定なら http://127.0.0.1:37891。127.0.0.1 / localhost 以外は読まない
#   CLAUDE_ROTATOR_SESSION_TIMEOUT  curl の上限秒（既定 0.5）
set -u

input="$(cat)"
command -v jq >/dev/null 2>&1 || exit 1
command -v curl >/dev/null 2>&1 || exit 1

base="${ANTHROPIC_BASE_URL:-http://127.0.0.1:37891}"
base="${base%/}"
# 接続先はループバックの数値ポートだけ。ユーザー情報（@）・パス・クエリ・断片を含む値は通さない。
[[ "$base" =~ ^http://(127\.0\.0\.1|localhost):[0-9]{1,5}$ ]] || exit 1

timeout="${CLAUDE_ROTATOR_SESSION_TIMEOUT:-0.5}"
[[ "$timeout" =~ ^[0-9]+(\.[0-9]+)?$ ]] || timeout=0.5

# 古いプロキシは /internal/session/ を知らず、その要求を上流へ転送してしまう。
# /internal/health の features に session-status があるときだけ問い合わせる。
health="$(curl -fsS --noproxy '*' --max-time "$timeout" "${base}/internal/health" 2>/dev/null)" || exit 1
printf '%s' "$health" | jq -e '(.features // []) | index("session-status") != null' >/dev/null 2>&1 || exit 1

fields="$(printf '%s' "$input" | jq -r '[(.session_id // "" | tostring), (.model.id // "" | tostring)] | @tsv' 2>/dev/null)" || exit 1
session_id="${fields%%$'\t'*}"
model_id="${fields#*$'\t'}"
[ -n "$session_id" ] || exit 1
# プロキシのセッション鍵（src/session-key.js: 128文字まで）と同じ形だけを通す
[[ "$session_id" =~ ^[A-Za-z0-9._:-]{1,128}$ ]] || exit 1

if command -v shasum >/dev/null 2>&1; then
  sid="$(printf '%s' "$session_id" | shasum -a 256 | cut -c1-12)"
elif command -v sha256sum >/dev/null 2>&1; then
  sid="$(printf '%s' "$session_id" | sha256sum | cut -c1-12)"
else
  exit 1
fi
[[ "$sid" =~ ^[0-9a-f]{12}$ ]] || exit 1

family=""
case "$model_id" in *fable*) family="?family=fable" ;; esac

body="$(curl -fsS --noproxy '*' --max-time "$timeout" "${base}/internal/session/${sid}${family}" 2>/dev/null)" || exit 1

out="$(printf '%s' "$body" | jq -r '
  (.session // null) as $s
  | if $s == null then empty else
    ($s.lastSent // $s.detour // $s.bound // null) as $a
    | if $a == null then empty else
      ($a.quota // {}) as $q
      | (first(($q.weeklyScoped // [])[] | select(.key == "fable")) // {}) as $fb
      | (($a.name // $a.id // "") | tostring | gsub("[[:cntrl:]]"; " ")),
        (if $q.unified7d == null then "" else ($q.unified7d * 100 | round | tostring) end),
        (if $q.unified7dReset == null then "0" else ($q.unified7dReset / 1000 | floor | tostring) end),
        (if $fb.utilization == null then "" else ($fb.utilization * 100 | round | tostring) end),
        (if $fb.resetAt == null then "0" else ($fb.resetAt / 1000 | floor | tostring) end)
      end
    end
' 2>/dev/null)" || exit 1
[ -n "$out" ] || exit 1
printf '%s\n' "$out"
