# Regenerate from the repo root after `corepack pnpm exec tsup`: vhs docs/assets/daemon-doctor.tape
# A neutral demo home (HOME=/tmp/demo, user demo, daemon name demo). Uses dist/ and removes /tmp/demo at the end.
Output docs/assets/daemon-doctor.gif

Set Shell "bash"
Set FontSize 14
Set Width 1240
Set Height 640
Set Padding 16
Set TypingSpeed 45ms
Env HOME "/tmp/demo"
Env USER "demo"

Hide
Type `export PS1='demo:project$ ' VPD="$PWD/dist/cli/bin.js" NODE="$(command -v node)"` Enter
Type `rm -rf /tmp/demo && mkdir -p /tmp/demo/project && cd /tmp/demo/project` Enter
Type `viewport-daemon() { "$NODE" "$VPD" "$@"; }` Enter
Type `viewport-daemon up --name demo >/dev/null 2>&1; clear` Enter
Sleep 2s
Show

Type "viewport-daemon doctor"
Sleep 400ms
Enter
Sleep 6s

Hide
Type `viewport-daemon down >/dev/null 2>&1; cd / && rm -rf /tmp/demo` Enter
Sleep 1s
