#!/usr/bin/env bash
# 案④の起動スクリプト（試験用・macOS 専用: security / nc -G / stat -f を使う）
#
# 別の CLAUDE_CONFIG_DIR に保存した claude.ai のログイン（サブスクリプション）で Claude Code を起動し、
# 推論の要求だけを本番プロキシ（ANTHROPIC_BASE_URL）へ送る。ANTHROPIC_AUTH_TOKEN は外す。
# 公式: https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways
#
# このスクリプトは、トークン・パスワード・鍵の値を読まない・表示しない。ログインもしない。
# 本番の ~/.claude、~/.config/claude-rotator、プロキシ（37891）には書き込まない・止めない。
#
# 使い方:
#   launch-subscription-via-proxy.sh check   … 状態の確認だけ（起動しない）
#   launch-subscription-via-proxy.sh login   … ログイン用に起動（BASE_URL なし）。画面で /login を本人が実行する
#   launch-subscription-via-proxy.sh proxy [claude の引数...]   … 案④で起動（既定）
#   launch-subscription-via-proxy.sh direct [claude の引数...]  … 比較用。BASE_URL なしで起動（試験口座の枠を直接使う）
#   launch-subscription-via-proxy.sh standard [claude の引数...]  … 案④を普段の設定（~/.claude）で起動。ANTHROPIC_AUTH_TOKEN を空にし、/feedback を止める
#   launch-subscription-via-proxy.sh settings-json  … proxy のときに --settings で渡す JSON を表示するだけ
#
# 環境変数で変えられるもの:
#   CLAUDE_ROTATOR_TEST_CONFIG_DIR  既定 ${HOME}/.claude-rotator-test-4（絶対パス・末尾の / なし。Keychain の項目名がこの文字列で決まるので、毎回同じ書き方にする）
#   CLAUDE_ROTATOR_PROXY_URL        既定 http://127.0.0.1:37891
#   CLAUDE_ROTATOR_TEST_ASSUME_FIRST_PARTY=1  本番と同じく _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1 を付ける（比較用。既定は付けない。Remote Control には効かない）
#   CLAUDE_BIN                      既定 ${HOME}/.local/bin/claude
#   CLAUDE_ROTATOR_STATUSLINE_COMMAND  proxy で起動するときに --settings で渡す statusLine のコマンド。
#                                   既定は ${HOME}/.claude/statusline.sh があれば 'bash $HOME/.claude/statusline.sh'。
#                                   空文字にすると渡さない。本番の settings.json は丸ごと渡さない（env に API キー系の設定があるため）
#
# 口座ごとに設定フォルダを分ける例（別の口座で試すとき）:
#   CLAUDE_ROTATOR_TEST_CONFIG_DIR="$HOME/.claude-rotator-test-b" launch-subscription-via-proxy.sh check
#   CLAUDE_ROTATOR_TEST_CONFIG_DIR="$HOME/.claude-rotator-test-b" launch-subscription-via-proxy.sh login
#   CLAUDE_ROTATOR_TEST_CONFIG_DIR="$HOME/.claude-rotator-test-b" launch-subscription-via-proxy.sh proxy
set -euo pipefail

MODE="${1:-proxy}"
[ $# -gt 0 ] && shift

CONFIG_DIR="${CLAUDE_ROTATOR_TEST_CONFIG_DIR:-${HOME}/.claude-rotator-test-4}"
PROXY_URL="${CLAUDE_ROTATOR_PROXY_URL:-http://127.0.0.1:37891}"
CLAUDE_BIN="${CLAUDE_BIN:-${HOME}/.local/bin/claude}"

die() { echo "止めました: $*" >&2; exit 1; }

# --- standard: 普段の設定（~/.claude）のまま案④で起動する ------------------------
# 試験用フォルダ（CLAUDE_ROTATOR_TEST_CONFIG_DIR）の確かめは行わない。--settings を拒む確認と
# claude の実行ファイルの確認は残す。~/.claude/settings.json は読まない・変えない
# （Rotator 本体が ANTHROPIC_AUTH_TOKEN の有無で資格の扱いを決めているため。src/cli.js の
# claudeLoginOverrideSource）。トークンはこのセッションの --settings の env で空にするだけ。
if [ "${MODE}" = "standard" ]; then
  for arg in "$@"; do
    case "$arg" in --settings|--settings=*) die "--settings は渡せません（standard はこのスクリプトが渡します）" ;; esac
  done
  [ -x "${CLAUDE_BIN}" ] || die "claude が見つかりません: ${CLAUDE_BIN}"
  command -v jq >/dev/null 2>&1 || die "jq が見つかりません（ログインの有無の確認に使います）"
  std_email=""
  if [ -f "${HOME}/.claude.json" ]; then
    std_email="$(jq -r '.oauthAccount.emailAddress // empty' "${HOME}/.claude.json" 2>/dev/null || true)"
  fi
  [ -n "${std_email}" ] || die "~/.claude.json に claude.ai のログインがありません。先にログインしてください"
  std_hostport="${PROXY_URL#*://}"; std_hostport="${std_hostport%%/*}"
  nc -z -G 2 "${std_hostport%:*}" "${std_hostport##*:}" >/dev/null 2>&1 \
    || die "プロキシが応答しません（${PROXY_URL}）。このスクリプトはプロキシを起動しません。普段の起動は command claude"
  echo "案④（普段の設定）で起動します: ログイン ${std_email} / ANTHROPIC_AUTH_TOKEN は空 / /feedback は無効" >&2
  exec env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    "${CLAUDE_BIN}" --settings '{"env":{"ANTHROPIC_AUTH_TOKEN":"","DISABLE_FEEDBACK_COMMAND":"1"}}' "$@"
fi

# --- 安全確認 ---------------------------------------------------------------
case "${CONFIG_DIR}" in
  /*) ;;
  *) die "CLAUDE_ROTATOR_TEST_CONFIG_DIR は絶対パスにしてください: ${CONFIG_DIR}" ;;
esac
case "${CONFIG_DIR}" in
  */) die "末尾の / を外してください（Keychain の項目名が変わるため）: ${CONFIG_DIR}" ;;
esac
if [ "${CONFIG_DIR}" = "${HOME}/.claude" ] || [ "${CONFIG_DIR}" = "${HOME}" ]; then
  die "本番の設定フォルダは使えません: ${CONFIG_DIR}"
fi
# 本番の ~/.claude・~/.config/claude-rotator の中や、シンボリックリンクで本番を指す場所も止める
case "${CONFIG_DIR}/" in
  "${HOME}/.claude/"*|"${HOME}/.config/claude-rotator/"*|"${HOME}/.config/") die "本番の設定の場所は使えません: ${CONFIG_DIR}" ;;
esac
case "${CONFIG_DIR}/" in
  *//*|*/./*|*/../*) die "パスに // ・ . ・ .. を含めないでください: ${CONFIG_DIR}" ;;
esac
# 実体のパス。まだ無い部分は、存在する最も近い親の実体（シンボリックリンクを解いたもの）に足して求める
physical_path() {
  local p="$1" rest=""
  while [ ! -e "$p" ] && [ "$p" != "/" ]; do
    rest="/${p##*/}${rest}"
    p="${p%/*}"; [ -n "$p" ] || p="/"
  done
  [ -d "$p" ] || return 1
  p="$(cd "$p" && pwd -P)" || return 1
  [ "$p" = "/" ] && p=""
  printf '%s%s' "$p" "$rest"
}
real_dir="$(physical_path "${CONFIG_DIR}")" || die "設定フォルダの親を確かめられません: ${CONFIG_DIR}"
real_home="$(physical_path "${HOME}")" || die "HOME を確かめられません"
real_home_claude="$(physical_path "${HOME}/.claude")" || real_home_claude="${real_home}/.claude"
real_rotator="$(physical_path "${HOME}/.config/claude-rotator")" || real_rotator="${real_home}/.config/claude-rotator"
real_config="$(physical_path "${HOME}/.config")" || real_config="${real_home}/.config"
# macOS の既定のボリュームは大文字小文字を区別しないので、小文字にそろえて比べる（区別するボリュームでは止めすぎるだけ）
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
case "$(lower "${real_dir}")/" in
  "$(lower "${real_home_claude}")/"*|"$(lower "${real_rotator}")/"*|"$(lower "${real_home}")/"|"$(lower "${real_config}")/")
    die "本番の設定の場所を指しています（実体 ${real_dir}）" ;;
esac
# 呼び出し側の --settings は受け付けない（API キー系の env や apiKeyHelper を持ち込めてしまうため）
for arg in "$@"; do
  case "$arg" in --settings|--settings=*) die "--settings は渡せません（statusLine はこのスクリプトが渡します）" ;; esac
done
[ -x "${CLAUDE_BIN}" ] || die "claude が見つかりません: ${CLAUDE_BIN}"

# 試験用の settings.json に API キー系の設定が入っていたら止める（キーの名前だけを見る。値は読まない）
if [ -f "${CONFIG_DIR}/settings.json" ] && grep -qE '"(ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|apiKeyHelper)"' "${CONFIG_DIR}/settings.json"; then
  die "${CONFIG_DIR}/settings.json に API キー系の設定名があります。試験の前提（サブスクリプションのログインだけ）と合いません"
fi

# Claude Code の Keychain の項目名（2.1.332 の本体の文字列より）:
#   CLAUDE_CONFIG_DIR を設定したとき "Claude Code-credentials-" + sha256(設定フォルダのパス) の先頭8文字
keychain_service() {
  local h
  h="$(printf '%s' "${CONFIG_DIR}" | shasum -a 256 | cut -c1-8)"
  printf 'Claude Code-credentials-%s' "$h"
}

# 項目が「あるかどうか」だけを調べる（-g / -w は使わない。中身は読まない）
keychain_has() {
  security find-generic-password -s "$1" >/dev/null 2>&1
}

# statusLine だけを持つ設定の JSON（--settings に渡す）。コマンドの " と \ を JSON 用に逃がす
statusline_settings_json() {
  local cmd="$1"
  cmd="${cmd//\\/\\\\}"
  cmd="${cmd//\"/\\\"}"
  printf '{"statusLine":{"type":"command","command":"%s"}}' "$cmd"
}

# 改行・タブなどの制御文字は JSON に入れられないので、起動の前に止める（呼び出し側で使う）
statusline_command_ok() {
  case "$1" in *[[:cntrl:]]*) return 1 ;; esac
  return 0
}

statusline_command() {
  if [ "${CLAUDE_ROTATOR_STATUSLINE_COMMAND+set}" = "set" ]; then
    printf '%s' "${CLAUDE_ROTATOR_STATUSLINE_COMMAND}"
  elif [ -f "${HOME}/.claude/statusline.sh" ]; then
    printf '%s' 'bash $HOME/.claude/statusline.sh'
  fi
}

proxy_reachable() {
  local hostport host port
  hostport="${PROXY_URL#*://}"; hostport="${hostport%%/*}"
  host="${hostport%:*}"; port="${hostport##*:}"
  nc -z -G 2 "$host" "$port" >/dev/null 2>&1
}

# 試験セッションに持ち込まないもの（値は見ずに外す）
UNSET_ARGS=(-u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_BASE_URL -u _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL -u CLAUDE_SECURESTORAGE_CONFIG_DIR)

case "${MODE}" in
  check)
    svc="$(keychain_service)"
    echo "設定フォルダ        : ${CONFIG_DIR} $( [ -d "${CONFIG_DIR}" ] && echo '（あり）' || echo '（まだない）')"
    echo "Keychainの項目名(推定): ${svc}"
    echo "  その項目          : $(keychain_has "${svc}" && echo 'あり' || echo 'なし')"
    echo "  本番の既定の項目  : Claude Code-credentials → $(keychain_has 'Claude Code-credentials' && echo 'あり（触らない）' || echo 'なし')"
    if [ -e "${CONFIG_DIR}/.credentials.json" ]; then
      echo "  予備のファイル    : ${CONFIG_DIR}/.credentials.json あり（$(stat -f '%z bytes, 更新 %Sm' "${CONFIG_DIR}/.credentials.json")。中身は開かない）"
    else
      echo "  予備のファイル    : なし（Keychain に入っていれば正常）"
    fi
    # ログイン中のメール（.claude.json の oauthAccount.emailAddress だけを読む。認証情報ではない）
    if [ -f "${CONFIG_DIR}/.claude.json" ] && command -v jq >/dev/null 2>&1; then
      echo "ログイン中のメール  : $(jq -r '.oauthAccount.emailAddress // "（未ログイン）"' "${CONFIG_DIR}/.claude.json" 2>/dev/null)"
    else
      echo "ログイン中のメール  : （まだログインしていない）"
    fi
    echo "プロキシ            : ${PROXY_URL} → $(proxy_reachable && echo '受付中' || echo '応答なし')"
    echo "claude              : ${CLAUDE_BIN}（$("${CLAUDE_BIN}" --version 2>/dev/null | head -1)）"
    # standard 用（普段の設定）。メールとキー名だけを見る。値は読まない
    if [ -f "${HOME}/.claude.json" ] && command -v jq >/dev/null 2>&1; then
      echo "standard のログイン : $(jq -r '.oauthAccount.emailAddress // "（未ログイン）"' "${HOME}/.claude.json" 2>/dev/null)（~/.claude.json）"
    else
      echo "standard のログイン : （~/.claude.json が無い）"
    fi
    if [ -f "${HOME}/.claude/settings.json" ] && command -v jq >/dev/null 2>&1 \
      && jq -e '.env | has("ANTHROPIC_AUTH_TOKEN")' "${HOME}/.claude/settings.json" >/dev/null 2>&1; then
      echo "settings.json       : env に ANTHROPIC_AUTH_TOKEN というキー名あり（Rotator の前提。あるのが正常）"
    else
      echo "settings.json       : env に ANTHROPIC_AUTH_TOKEN というキー名なし"
    fi
    ;;
  login)
    mkdir -p "${CONFIG_DIR}"
    echo "ログイン用に起動します（BASE_URL なし・設定フォルダ ${CONFIG_DIR}）。"
    echo "画面で /login →「Claude account with subscription」を選び、ブラウザで試験口座にログインしてください。"
    echo "終わったら /status でメールを確かめ、何も送らずに /exit してください。"
    exec env "${UNSET_ARGS[@]}" CLAUDE_CONFIG_DIR="${CONFIG_DIR}" "${CLAUDE_BIN}" "$@"
    ;;
  proxy)
    [ -d "${CONFIG_DIR}" ] || die "設定フォルダがありません。先に login を行ってください: ${CONFIG_DIR}"
    proxy_reachable || die "プロキシが応答しません（${PROXY_URL}）。このスクリプトはプロキシを起動しません"
    extra=()
    [ "${CLAUDE_ROTATOR_TEST_ASSUME_FIRST_PARTY:-0}" = "1" ] && extra+=(_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1)
    # 入力欄の下の表示（statusLine）だけを本番と同じにする。別の設定フォルダでは ~/.claude/settings.json が読まれないため
    settings_args=()
    sl_cmd="$(statusline_command)"
    statusline_command_ok "${sl_cmd}" || die "CLAUDE_ROTATOR_STATUSLINE_COMMAND に改行・タブなどの制御文字は使えません"
    if [ -n "${sl_cmd}" ]; then
      settings_args=(--settings "$(statusline_settings_json "${sl_cmd}")")
      echo "statusLine を渡します: ${sl_cmd}" >&2
    fi
    echo "案④で起動します: 設定フォルダ ${CONFIG_DIR} / ANTHROPIC_BASE_URL=${PROXY_URL} / ANTHROPIC_AUTH_TOKEN なし" >&2
    exec env "${UNSET_ARGS[@]}" \
      CLAUDE_CONFIG_DIR="${CONFIG_DIR}" \
      ANTHROPIC_BASE_URL="${PROXY_URL}" \
      CLAUDE_CODE_RETRY_WATCHDOG=1 \
      API_TIMEOUT_MS=1200000 \
      ${extra[@]+"${extra[@]}"} \
      "${CLAUDE_BIN}" ${settings_args[@]+"${settings_args[@]}"} "$@"
    ;;
  settings-json)
    # 確認用: proxy のときに --settings へ渡す JSON を表示するだけ（起動しない）
    sl_cmd="$(statusline_command)"
    statusline_command_ok "${sl_cmd}" || die "CLAUDE_ROTATOR_STATUSLINE_COMMAND に改行・タブなどの制御文字は使えません"
    if [ -n "${sl_cmd}" ]; then statusline_settings_json "${sl_cmd}"; echo; else echo "（statusLine は渡さない）"; fi
    ;;
  direct)
    [ -d "${CONFIG_DIR}" ] || die "設定フォルダがありません。先に login を行ってください: ${CONFIG_DIR}"
    echo "比較用に BASE_URL なしで起動します（試験口座の枠を直接使います。Rotator は通りません）" >&2
    exec env "${UNSET_ARGS[@]}" CLAUDE_CONFIG_DIR="${CONFIG_DIR}" CLAUDE_CODE_RETRY_WATCHDOG=1 "${CLAUDE_BIN}" "$@"
    ;;
  -h|--help|help)
    sed -n '2,/^set -euo pipefail/p' "$0" | sed -n 's/^#//p'
    ;;
  *)
    die "使い方: $0 {check|login|proxy|direct|standard|settings-json} [claude の引数...]"
    ;;
esac
