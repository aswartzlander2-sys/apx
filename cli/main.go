// apx — the Antiplex command-line tool.
//
//	apx start       first run: opens the graphical setup wizard; afterwards: starts Antiplex
//	apx stop        stops the running server
//	apx status      shows the frontend URL and backend status
//	apx re-install  reinstalls over an existing installation (keeps data unless told otherwise)
//	apx uninstall   removes Antiplex
//	apx logs        prints the server log
//	apx version
package main

import (
	_ "embed"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// Version is set at build time: -ldflags "-X main.Version=0.1.12"
var Version = "1.0.0"

// ReleaseURL is where app bundles are downloaded from; override with GNITO_RELEASE_URL.
var ReleaseURL = "https://github.com/aswartzlander2-sys/apx/releases/download/v{version}"

const (
	red    = "\x1b[31m"
	bred   = "\x1b[1;31m"
	green  = "\x1b[1;32m"
	yellow = "\x1b[33m"
	dim    = "\x1b[2m"
	bold   = "\x1b[1m"
	reset  = "\x1b[0m"
)

//go:embed logo.txt
var logo string

// The Antiplex logo with a grey → white gradient (Selkies-Forge style), plain when NO_COLOR is set.
func printBanner() {
	lines := strings.Split(strings.TrimRight(logo, "\n "), "\n")
	w := 0
	for _, l := range lines {
		if n := len([]rune(l)); n > w {
			w = n
		}
	}
	fmt.Println()
	for _, l := range lines {
		var b strings.Builder
		for i, r := range []rune(l) {
			if r == ' ' || os.Getenv("NO_COLOR") != "" {
				b.WriteRune(r)
				continue
			}
			v := 110 + 145*i/w
			fmt.Fprintf(&b, "\x1b[38;2;%d;%d;%dm%c", v, v, v, r)
		}
		fmt.Println("  " + b.String() + reset)
	}
	fmt.Printf("  %sapx v%s · the Antiplex server%s\n\n", dim, Version, reset)
}

func usage() {
	printBanner()
	fmt.Println(`Usage: apx <command>

Commands:
  start        Start Antiplex (opens the setup wizard the first time)
  stop         Stop the running server
  restart      Restart the server (add --reinit to replay setup)
  status       Show the frontend URL and backend status
  tls          Encrypt the connection (apx tls --self-signed, or --off)
  re-install   Reinstall over an existing installation
  uninstall    Remove Antiplex from this machine
  logs         Show the server log (use -f to follow)
  update       Download and install the latest version
  check-update Check whether a newer version is available
  version      Print the version

Options:
  --tui        (start / re-install) Use the text-mode setup wizard
  --reinit     (restart) Replay initialization, keeping accounts and files`)
}

func main() {
	cmd := ""
	if len(os.Args) >= 2 {
		cmd = os.Args[1]
	}

	// Running inside an Antiplex-spawned machine (terminal/workspace): there is nothing to install
	// or manage from in here, so any user command just says so. Internal (__) subcommands still run.
	if inAntiplexMachine() && !strings.HasPrefix(cmd, "__") {
		printBanner()
		fmt.Println(bold + "You are already in an Antiplex machine!" + reset)
		os.Exit(0)
	}

	if len(os.Args) < 2 {
		usage()
		return
	}
	args := os.Args[2:]

	// Before user-facing commands, show an update banner (from the last cached check) and, if the
	// cache is stale, refresh it in the background. Internal subcommands are skipped.
	if !strings.HasPrefix(cmd, "__") && cmd != "update" && cmd != "check-update" && cmd != "version" && cmd != "-v" && cmd != "--version" {
		updateBannerIfAvailable()
	}

	var code int
	switch cmd {
	case "start":
		code = cmdStart(args, false)
	case "re-install", "reinstall":
		code = cmdStart(args, true)
	case "stop":
		code = cmdStop()
	case "restart":
		code = cmdRestart(args)
	case "status":
		code = cmdStatus()
	case "tls":
		code = cmdTLS(args)
	case "uninstall":
		code = cmdUninstall(args)
	case "logs":
		code = cmdLogs(args)
	case "update":
		code = cmdUpdate(args)
	case "check-update", "check-updates":
		code = cmdCheckUpdate()
	case "version", "--version", "-v":
		fmt.Printf("apx %s (%s/%s)\n", Version, runtime.GOOS, runtime.GOARCH)
	case "help", "--help", "-h":
		usage()
	case "__pty":
		code = cmdPty(args)
	case "__wizard":
		code = cmdWizardAPI(args)
	case "__serve":
		code = cmdServe()
	case "__bundle": // release builds: gnito __bundle <repo-root> <out.tar.gz>
		code = cmdBundle(args)
	case "__checkupdate": // detached background update check
		code = cmdCheckUpdateBackground()
	default:
		fmt.Fprintf(os.Stderr, "Unknown command %q. Run \"apx help\".\n", cmd)
		code = 2
	}
	os.Exit(code)
}

// inAntiplexMachine reports whether gnito is running inside a terminal/workspace that Antiplex
// itself spawned. Antiplex sets GNITO_MACHINE=1 in those shells. (The host that runs Antiplex is
// named "gnito" by default, so hostname can't be used — that would wrongly block gnito on the host.)
func inAntiplexMachine() bool {
	return os.Getenv("GNITO_MACHINE") == "1"
}

func cmdPty(args []string) int {
	fs := flag.NewFlagSet("__pty", flag.ExitOnError)
	cols := fs.Int("cols", 100, "")
	rows := fs.Int("rows", 30, "")
	_ = fs.Parse(args)
	argv := fs.Args()
	if len(argv) > 0 && argv[0] == "--" {
		argv = argv[1:]
	}
	if len(argv) == 0 {
		fmt.Fprintln(os.Stderr, "__pty: no command")
		return 2
	}
	return runPty(argv, *cols, *rows)
}

func atoi(s string, def int) int {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil {
		return def
	}
	return n
}

func releaseURL() string {
	u := os.Getenv("GNITO_RELEASE_URL")
	if u == "" {
		u = ReleaseURL
	}
	return strings.TrimRight(strings.ReplaceAll(u, "{version}", Version), "/")
}

func cmdBundle(args []string) int {
	if len(args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: gnito __bundle <repo-root> <out.tar.gz>")
		return 2
	}
	sum, err := bundleSource(args[0], args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if err := os.WriteFile(args[1]+".sha256", []byte(sum+"  "+filepath.Base(args[1])+"\n"), 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Println(sum)
	return 0
}
