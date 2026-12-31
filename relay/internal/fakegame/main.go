// Command fakegame stands in for a Roblox game server in server/relay.test.ts:
// like one, it takes a WebTransport session from play.roblox.com only. It
// echoes datagrams and streams; the datagram "bye" makes it close the session.
// Usage: fakegame cert.pem key.pem. It prints its port.
package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"

	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

func echo(session *webtransport.Session) {
	go func() {
		for {
			datagram, err := session.ReceiveDatagram(context.Background())
			if err != nil {
				return
			}
			if string(datagram) == "bye" {
				session.CloseWithError(42, "server done")
			} else {
				session.SendDatagram(datagram)
			}
		}
	}()
	for {
		in, err := session.AcceptUniStream(context.Background())
		if err != nil {
			return
		}
		go func() {
			out, err := session.OpenUniStreamSync(context.Background())
			if err != nil {
				return
			}
			io.Copy(out, in)
			out.Close()
		}()
	}
}

func main() {
	certificate, err := tls.LoadX509KeyPair(os.Args[1], os.Args[2])
	if err != nil {
		log.Fatal(err)
	}
	socket, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		log.Fatal(err)
	}
	server := webtransport.Server{
		H3:          http3.Server{TLSConfig: &tls.Config{Certificates: []tls.Certificate{certificate}}},
		CheckOrigin: func(r *http.Request) bool { return r.Header.Get("Origin") == "https://play.roblox.com" },
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/wt", func(w http.ResponseWriter, r *http.Request) {
		session, err := server.Upgrade(w, r)
		if err != nil {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		go echo(session)
	})
	server.H3.Handler = mux
	fmt.Println(socket.LocalAddr().(*net.UDPAddr).Port)
	log.Fatal(server.Serve(socket))
}
