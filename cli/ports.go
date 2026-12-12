package main

// "apx ports": see or change where Antiplex listens — the web app, its backend, and the apxc ports
// (515 and 915 by default). Saved in the server config; the server restarts to use them.

import (
	"bufio"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

func portList(v any) []int {
	var out []int
	if a, ok := v.([]any); ok {
		for _, x := range a {
			if f, ok := x.(float64); ok {
				out = append(out, int(f))
			}
		}
	}
	return out
}

func joinPorts(p []int) string {
	s := make([]string, len(p))
	for i, x := range p {
		s[i] = strconv.Itoa(x)
	}
	return strings.Join(s, ", ")
}

func parsePorts(s string) ([]int, error) {
	var out []int
	for _, f := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' }) {
		n, err := strconv.Atoi(f)
		if err != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("%q isn’t a port number (1–65535)", f)
		}
		out = append(out, n)
	}
	if len(out) == 0 || len(out) > 4 {
		return nil, fmt.Errorf("give one to four ports")
	}
	return out, nil
}

func cmdPorts(args []string) int {
	fs := flag.NewFlagSet("ports", flag.ContinueOnError)
	web := fs.Int("web", 0, "port of the web app")
	backend := fs.Int("backend", 0, "port of the backend (local only)")
	apxc := fs.String("apxc", "", "ports apxc connects to, e.g. 515,915")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	in, err := loadInstall()
	if err != nil {
		fmt.Println("Antiplex is not installed. Run \"apx start\" to set it up.")
		return 1
	}
	cfg, raw, err := readConfigMap(in.ConfigFile)
	if err != nil {
		badLine("Could not read the server config: " + err.Error())
		return 1
	}
	curApx := []int{515, 915}
	if a, ok := cfg["apx"].(map[string]any); ok {
		if p := portList(a["ports"]); len(p) > 0 {
			curApx = p
		}
	}
	newWeb, newBackend, newApx := in.Frontend, in.Backend, curApx

	interactive := *web == 0 && *backend == 0 && *apxc == ""
	if interactive {
		fmt.Printf("\n  %sPorts%s %s— press Enter to keep a value%s\n\n", bold, reset, grey, reset)
		rd := bufio.NewReader(os.Stdin)
		ask := func(label, cur string) string {
			fmt.Printf("  %s%-22s%s [%s]: ", bold, label, reset, cur)
			l, _ := rd.ReadString('\n')
			return strings.TrimSpace(l)
		}
		for {
			v := ask("Web app port", strconv.Itoa(in.Frontend))
			if v == "" {
				break
			}
			if n, e := strconv.Atoi(v); e == nil && n > 0 && n < 65536 {
				newWeb = n
				break
			}
			badLine("That isn’t a port number.")
		}
		for {
			v := ask("apxc ports", joinPorts(curApx))
			if v == "" {
				break
			}
			if p, e := parsePorts(v); e == nil {
				newApx = p
				break
			} else {
				badLine(e.Error())
			}
		}
		for {
			v := ask("Backend port (local)", strconv.Itoa(in.Backend))
			if v == "" {
				break
			}
			if n, e := strconv.Atoi(v); e == nil && n > 0 && n < 65536 {
				newBackend = n
				break
			}
			badLine("That isn’t a port number.")
		}
	} else {
		if *web != 0 {
			newWeb = *web
		}
		if *backend != 0 {
			newBackend = *backend
		}
		if *apxc != "" {
			p, e := parsePorts(*apxc)
			if e != nil {
				badLine(e.Error())
				return 2
			}
			newApx = p
		}
	}
	// no clashes between our own ports
	seen := map[int]string{}
	for _, x := range append([]int{newWeb, newBackend}, newApx...) {
		if seen[x] != "" {
			badLine(fmt.Sprintf("Port %d is used twice. Each one needs its own port.", x))
			return 2
		}
		seen[x] = "x"
	}
	if newWeb == in.Frontend && newBackend == in.Backend && joinPorts(newApx) == joinPorts(curApx) {
		okLine("Nothing changed.")
		return 0
	}

	// system-wide installs keep the config in a root-owned folder: finish with administrator rights
	if runtime.GOOS != "windows" && os.Geteuid() != 0 && in.Mode == "admin" {
		if f, e := os.OpenFile(in.ConfigFile, os.O_WRONLY, 0); e != nil {
			self, _ := os.Executable()
			fmt.Printf("  %sSaving needs administrator rights (system-wide install)…%s\n", grey, reset)
			c := exec.Command(elevator(), "env", "GNITO_STATE_FILE="+stateFile(), self, "ports",
				"--web", strconv.Itoa(newWeb), "--backend", strconv.Itoa(newBackend), "--apxc", strings.ReplaceAll(joinPorts(newApx), " ", ""))
			c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
			if c.Run() != nil {
				return 1
			}
			return 0
		} else {
			f.Close()
		}
	}

	ports, _ := cfg["ports"].(map[string]any)
	if ports == nil {
		ports = map[string]any{}
	}
	ports["frontend"], ports["backend"] = newWeb, newBackend
	cfg["ports"] = ports
	ax, _ := cfg["apx"].(map[string]any)
	if ax == nil {
		ax = map[string]any{"enabled": true}
	}
	ax["ports"] = newApx
	cfg["apx"] = ax
	if err := writeConfigMap(in.ConfigFile, cfg, raw); err != nil {
		badLine("Could not save the config: " + err.Error())
		return 1
	}
	in.Frontend, in.Backend = newWeb, newBackend
	_ = saveInstall(stateFile(), in)
	okLine(fmt.Sprintf("Saved: web app %d · apxc %s · backend %d", newWeb, joinPorts(newApx), newBackend))
	if len(newApx) > 0 && joinPorts(newApx) != "515, 915" {
		fmt.Printf("  %s·%s apxc users add the port: %sapxc <server> -p %d%s\n", grey, reset, bold, newApx[0], reset)
	}
	_ = spin("Restarting Antiplex…", "Restarted with the new ports", func() error { stopServer(in); return startServer(in) })
	printAccess(in)
	return 0
}
