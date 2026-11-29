# Regenerate from the repo root after `corepack pnpm exec tsup`: vhs docs/assets/daemon-session.tape
# A sandboxed session from start to stop in a neutral demo home (HOME=/tmp/demo, user demo, daemon name demo):
# the session prints, is refused the daemon home by the child sandbox, and its exit code comes back. Uses dist/.
Output docs/assets/daemon-session.gif

Set Shell "bash"
Set FontSize 14
Set Width 1240
Set Height 720
Set Padding 16
Set TypingSpeed 45ms
Env HOME "/tmp/demo"
Env USER "demo"

Hide
Type `export PS1='demo:project$ ' VPD="$PWD/dist/cli/bin.js" NODE="$(command -v node)"` Enter
Type `rm -rf /tmp/demo && mkdir -p /tmp/demo/project && cd /tmp/demo/project` Enter
Type `viewport-daemon() { "$NODE" "$VPD" "$@"; }` Enter
Type "clear" Enter
Sleep 1s
Show

Type "viewport-daemon up --name demo"
Sleep 400ms
Enter
Sleep 4s
Type "clear" Enter
Sleep 300ms
Type `viewport-daemon run -- sh -c 'echo "building..."; ls ~/.viewport/daemon; exit 3'`
Sleep 400ms
Enter
Sleep 3s
Type "echo $?"
Sleep 300ms
Enter
Sleep 1500ms
Type "viewport-daemon down"
Sleep 300ms
Enter
Sleep 3s

Hide
Type `cd / && rm -rf /tmp/demo` Enter
Sleep 1s
