package main

// The Antiplex start / restart / status screen (Selkies-Forge style): gradient logo, a spinner
// while it works, ✔ ✘ lines, and one clear summary of where to go.

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	white = "\x1b[97m"
	grey  = "\x1b[90m"
)

func rule()             { fmt.Printf("  %s%s%s\n", grey, strings.Repeat("─", 62), reset) }
func okLine(s string)   { fmt.Printf("\r\x1b[2K  %s✔%s %s\n", green, reset, s) }
func badLine(s string)  { fmt.Printf("\r\x1b[2K  %s✘%s %s\n", bred, reset, s) }
func warnLine(s string) { fmt.Printf("\r\x1b[2K  %s!%s %s\n", yellow, reset, s) }

// spin shows a spinner with msg while fn runs, then a ✔ (done) or ✘ line.
func spin(msg, done string, fn func() error) error {
	stop := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		frames := []rune("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏")
		i := 0
		for {
			select {
			case <-stop:
				close(finished)
				return
			default:
			}
			fmt.Printf("\r\x1b[2K  %s%c%s %s", white, frames[i%len(frames)], reset, msg)
			i++
			time.Sleep(90 * time.Millisecond)
		}
	}()
	err := fn()
	close(stop)
	<-finished
	if err != nil {
		badLine(fmt.Sprintf("%s: %v", msg, err))
	} else {
		okLine(done)
	}
	return err
}

func portOpen(p int) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)), 700*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// screenHeader clears the terminal and draws the logo (only on a real terminal).
func screenHeader() {
	if fi, err := os.Stdout.Stat(); err == nil && fi.Mode()&os.ModeCharDevice != 0 {
		fmt.Print("\x1b[2J\x1b[3J\x1b[H")
	}
	printBanner()
}

// printAccess is the summary under start / restart / status.
func printAccess(in *Install) {
	ok, ver := healthy(in.Frontend)
	scheme := "http"
	if cfg, _, err := readConfigMap(in.ConfigFile); err == nil {
		if tls, isMap := cfg["tls"].(map[string]any); isMap {
			if m, _ := tls["mode"].(string); m == "files" {
				scheme = "https"
			}
		}
	}
	host, _ := os.Hostname()
	row := func(k, v string) { fmt.Printf("  %s%-16s%s %s\n", grey, k, reset, v) }
	fmt.Println()
	rule()
	if ok {
		fmt.Printf("  %s●%s %sAntiplex %s is running%s\n", green, reset, bold, ver, reset)
	} else {
		fmt.Printf("  %s●%s %sAntiplex isn’t answering%s %s(run \"apx logs\")%s\n", bred, reset, bold, reset, grey, reset)
	}
	rule()
	_ = scheme
	row("Web app", fmt.Sprintf("%shttp://localhost:%d/%s  %s·  https://localhost:%d/%s", bold, in.Frontend, reset, grey, in.Frontend, reset))
	if host != "" {
		row("On your network", fmt.Sprintf("http://%s:%d/  %s·  https://%s:%d/%s", host, in.Frontend, grey, host, in.Frontend, reset))
	}
	apxPorts := []int{515, 915}
	if cfg, _, err := readConfigMap(in.ConfigFile); err == nil {
		if a, ok := cfg["apx"].(map[string]any); ok {
			if p := portList(a["ports"]); len(p) > 0 {
				apxPorts = p
			}
		}
	}
	open := 0
	for _, p := range apxPorts {
		if portOpen(p) {
			open++
		}
	}
	door := grey + "closed" + reset
	switch {
	case open == len(apxPorts):
		door = green + "ports " + joinPorts(apxPorts) + " open" + reset
	case open > 0:
		door = yellow + "some of " + joinPorts(apxPorts) + " open" + reset
	}
	name := host
	if name == "" {
		name = "<this computer>"
	}
	cmd := "apxc " + name
	if joinPorts(apxPorts) != "515, 915" {
		cmd += " -p " + strconv.Itoa(apxPorts[0])
	}
	row("Terminal", fmt.Sprintf("%s   %s(%s%s)%s", cmd, grey, door, grey, reset))
	row("Mode", map[string]string{"admin": "system-wide (" + in.InstallDir + ")", "user": "just you (" + in.InstallDir + ")"}[in.Mode])
	row("Data", in.DataDir)
	rule()
	if scheme == "http" {
		fmt.Printf("  %s·%s Both http and https answer on the same port. https uses a self-signed certificate\n", grey, reset)
		fmt.Printf("    %s(browsers ask once) — for a warning-free one, put it behind a proxy with a real domain.%s\n", grey, reset)
	}
	fmt.Printf("  %s·%s A new server asks for the Owner account on the first visit.\n", grey, reset)
	fmt.Printf("  %s·%s %sapx stop%s · %sapx restart%s · %sapx update%s · %sapx logs -f%s\n\n", grey, reset, bold, reset, bold, reset, bold, reset, bold, reset)
}
