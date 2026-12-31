# Recorded with https://github.com/charmbracelet/vhs, by docs/demo.sh
Output "/tmp/demo.gif"

Set Shell "bash"
Set FontFamily "JetBrains Mono"
Set FontSize 18
Set LineHeight 1.35
Set Width 1240
Set Height 700
Set Padding 28
Set Margin 28
Set MarginFill "#b4cf66"
Set WindowBar Colorful
Set WindowBarSize 44
Set BorderRadius 14
# Catppuccin Mocha, with a lighter gray
Set Theme { "name": "demo", "black": "#45475a", "red": "#f38ba8", "green": "#a6e3a1", "yellow": "#f9e2af", "blue": "#89b4fa", "magenta": "#f5c2e7", "cyan": "#94e2d5", "white": "#bac2de", "brightBlack": "#8c92ad", "brightRed": "#f38ba8", "brightGreen": "#a6e3a1", "brightYellow": "#f9e2af", "brightBlue": "#89b4fa", "brightMagenta": "#f5c2e7", "brightCyan": "#94e2d5", "brightWhite": "#a6adc8", "background": "#1e1e2e", "foreground": "#cdd6f4", "selection": "#585b70", "cursor": "#b4cf66" }
Set TypingSpeed 45ms
Set Framerate 25

Hide
Type "source /tmp/prompt; cd ~; clear"
Enter
Sleep 500ms
Show

Sleep 800ms
Type "pear-backup create pear.tar"
Sleep 400ms
Enter
Sleep 4s

Hide
Type "clear"
Enter
Sleep 300ms
Show

Type "pear-backup inspect pear.tar"
Sleep 400ms
Enter
Sleep 4500ms

Hide
Type "mv pear.tar /home/new-laptop; export HOME=/home/new-laptop; cd ~; clear"
Enter
Sleep 500ms
Show

Type "# on your new laptop"
Enter
Sleep 700ms
Type "pear-backup restore pear.tar"
Sleep 400ms
Enter
Sleep 6s
