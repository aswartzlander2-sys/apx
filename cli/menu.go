package main

// "apx" on its own opens a menu of every action (the same ↑↓ menu as apxc): the screen is cleared
// for each menu, the action runs, and you come back to the menu afterwards.

import (
	"fmt"
	"os"
	"unicode/utf8"

	"golang.org/x/term"
)

type mItem struct{ label, hint, value string }

// readKey reads one key in raw mode.
func readKey() string {
	b := make([]byte, 16)
	n, err := os.Stdin.Read(b)
	if err != nil || n == 0 {
		return "q"
	}
	b = b[:n]
	switch {
	case b[0] == 0x1b && n >= 3 && (b[1] == '[' || b[1] == 'O'):
		switch b[2] {
		case 'A':
			return "up"
		case 'B':
			return "down"
		case 'C':
			return "right"
		case 'D':
			return "left"
		}
		return ""
	case b[0] == 0x1b:
		return "esc"
	case b[0] == '\r' || b[0] == '\n':
		return "enter"
	case b[0] == 3:
		return "ctrl-c"
	}
	r, _ := utf8.DecodeRune(b)
	return string(r)
}

// tuiMenu draws the menu and returns the chosen value ("" = quit).
func tuiMenu(head func(), title string, items []mItem) string {
	fd := int(os.Stdin.Fd())
	old, err := term.MakeRaw(fd)
	if err != nil {
		return ""
	}
	defer term.Restore(fd, old)
	out := func(s string) { fmt.Print(stringsReplaceNL(s)) }
	sel := 0
	for {
		out("\x1b[2J\x1b[3J\x1b[H\x1b[?25l")
		term.Restore(fd, old)
		head()
		term.MakeRaw(fd)
		out(fmt.Sprintf("  %s%s%s%s\n", bold, white, title, reset))
		out(fmt.Sprintf("  %s↑↓ move · enter choose · q quit%s\n\n", grey, reset))
		for i, it := range items {
			if i == sel {
				out(fmt.Sprintf("  %s❯%s %s%s%-22s%s %s%s%s\n", white, reset, bold, white, it.label, reset, "\x1b[37m", it.hint, reset))
			} else {
				out(fmt.Sprintf("    %-22s %s%s%s\n", it.label, grey, it.hint, reset))
			}
		}
		switch k := readKey(); k {
		case "up", "k":
			sel = (sel + len(items) - 1) % len(items)
		case "down", "j":
			sel = (sel + 1) % len(items)
		case "enter", "right":
			out("\x1b[?25h")
			return items[sel].value
		case "q", "esc", "ctrl-c":
			out("\x1b[?25h")
			return ""
		default:
			if len(k) == 1 && k[0] >= '1' && k[0] <= '9' && int(k[0]-'1') < len(items) {
				out("\x1b[?25h")
				return items[k[0]-'1'].value
			}
		}
	}
}

func stringsReplaceNL(s string) string {
	b := make([]byte, 0, len(s)+8)
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' && (i == 0 || s[i-1] != '\r') {
			b = append(b, '\r')
		}
		b = append(b, s[i])
	}
	return string(b)
}

func pressAnyKey() {
	fd := int(os.Stdin.Fd())
	fmt.Printf("\n  %spress any key to go back to the menu%s", grey, reset)
	if old, err := term.MakeRaw(fd); err == nil {
		readKey()
		term.Restore(fd, old)
	}
	fmt.Println()
}

// cmdMenu is "apx" with no command, on a terminal.
func cmdMenu() int {
	for {
		in, err := loadInstall()
		installed := err == nil
		running := false
		if installed {
			running, _ = healthy(in.Frontend)
		}
		state := "not installed yet"
		if installed {
			state = "installed " + in.Version + " · " + map[bool]string{true: "running", false: "stopped"}[running]
		}
		var items []mItem
		if !installed {
			items = []mItem{
				{"Set up Antiplex", "install and start it (setup wizard)", "start"},
				{"Version", "apx " + Version, "version"},
				{"Quit", "", "quit"},
			}
		} else {
			items = []mItem{
				{"Status", "where to open it, apxc ports", "status"},
				{map[bool]string{true: "Restart", false: "Start"}[running], map[bool]string{true: "stop and start the server", false: "start the server"}[running], map[bool]string{true: "restart", false: "start"}[running]},
				{"Stop", "stop the server", "stop"},
				{"Update", "newest apx + app, keeps everything", "update"},
				{"Logs", "the last lines of the server log", "logs"},
				{"Ports", "web app, apxc and backend ports", "ports"},
				{"Turn on HTTPS", "a self-signed certificate", "tls-on"},
				{"Turn off HTTPS", "back to plain http", "tls-off"},
				{"Re-install", "run setup again, keeps your data", "reinstall"},
				{"Uninstall", "remove Antiplex from this computer", "uninstall"},
				{"Version", "apx " + Version, "version"},
				{"Quit", "", "quit"},
			}
		}
		head := func() {
			printBanner()
			fmt.Printf("  %s%s%s\n\n", grey, state, reset)
		}
		v := tuiMenu(head, "What do you want to do?", items)
		if v == "" || v == "quit" {
			fmt.Print("\x1b[2J\x1b[3J\x1b[H")
			return 0
		}
		fmt.Print("\x1b[2J\x1b[3J\x1b[H")
		switch v {
		case "status":
			cmdStatus()
		case "start":
			cmdStart(nil, false)
		case "restart":
			cmdRestart(nil)
		case "stop":
			screenHeader()
			cmdStop()
		case "update":
			screenHeader()
			cmdUpdate(nil)
		case "logs":
			screenHeader()
			cmdLogs(nil)
		case "ports":
			screenHeader()
			cmdPorts(nil)
		case "tls-on":
			screenHeader()
			cmdTLS([]string{"--self-signed"})
		case "tls-off":
			screenHeader()
			cmdTLS([]string{"--off"})
		case "reinstall":
			cmdStart(nil, true)
		case "uninstall":
			screenHeader()
			cmdUninstall(nil)
		case "version":
			screenHeader()
			fmt.Printf("  apx %s\n", Version)
		}
		pressAnyKey()
	}
}
