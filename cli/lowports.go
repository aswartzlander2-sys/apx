package main

// apx serves apxc on TCP 515 and 915. On Linux, ports below 1024 need a privilege, so apx asks
// sudo once to give its own Node.js runtime the CAP_NET_BIND_SERVICE capability (setcap) — the
// server itself never runs as root. macOS and Windows let normal programs use these ports.

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

func ensureLowPorts(in *Install) {
	if runtime.GOOS != "linux" || in == nil || in.NodePath == "" || os.Geteuid() == 0 {
		return
	}
	if out, err := exec.Command("getcap", in.NodePath).Output(); err == nil && strings.Contains(string(out), "cap_net_bind_service") {
		return
	}
	setcap, err := exec.LookPath("setcap")
	if err != nil {
		for _, p := range []string{"/usr/sbin/setcap", "/sbin/setcap"} {
			if _, e := os.Stat(p); e == nil {
				setcap = p
				break
			}
		}
	}
	if setcap == "" {
		fmt.Printf("%s! apxc access (ports 515 and 915) needs the setcap tool: install libcap2-bin (Debian/Ubuntu) or libcap (Fedora/Arch), then run apx restart.%s\n", yellow, reset)
		return
	}
	fmt.Printf("%sAntiplex opens ports 515 and 915 for apxc. sudo is needed once to allow that (setcap on its own runtime, %s).%s\n", dim, in.NodePath, reset)
	cmd := exec.Command(elevator(), setcap, "cap_net_bind_service=+ep", in.NodePath)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		fmt.Printf("%s! Ports 515 and 915 could not be allowed (%v). The web app works; apxc can't connect until you run apx restart and allow it.%s\n", yellow, err, reset)
		return
	}
	fmt.Printf("%s✔ Ports 515 and 915 allowed%s\n", green, reset)
}
