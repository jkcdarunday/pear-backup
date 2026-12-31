#!/bin/sh
# Record docs/demo.gif from docs/demo.tape, with invented data. Everything else stays in the container
set -e
root=$(cd "$(dirname "$0")/.." && pwd)

docker run --rm --ulimit core=1 --network none -v "$root:/app:ro" -w /app \
  --entrypoint sh ghcr.io/charmbracelet/vhs:latest -ec '
    bare=$(ls /app/node_modules/bare-runtime-linux-*/bin/bare | head -1)
    printf "#!/bin/sh\nexec %s /app/bin.js \"\$@\"\n" "$bare" > /usr/local/bin/pear-backup
    chmod +x /usr/local/bin/pear-backup
    cp docs/demo-prompt.sh /tmp/prompt
    mkdir -p /home/new-laptop
    "$bare" docs/demo.js /home/me
    HOME=/home/me vhs docs/demo.tape >&2
    cat /tmp/demo.gif
  ' > "$root/docs/demo.gif"
