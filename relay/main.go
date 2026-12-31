// Command relay makes one WebTransport connection to a Roblox game server for
// server/relay.ts, which runs one of these per player and talks to it over
// stdin and stdout: each message is a u32 length, then the bytes. The first
// one in is { "url", "hashes": [base64] }; the rest, both ways, are the frames
// server/relay.ts describes.
//
// It is Go because the game servers refuse any Origin but those of Roblox's
// own pages (and localhost), and the JavaScript clients cannot set one.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"
)

const (
	ready byte = iota
	datagram
	open
	data
	fin
	reset
	stop
	closed
	ack
	failed // to server/relay.ts only: why there is no connection
)

const (
	origin         = "https://play.roblox.com"
	connectTimeout = 10 * time.Second
	chunk          = 64 << 10
	// Sent to the browser and not yet acknowledged, before reading more from
	// the game server.
	window = 2 << 20
	// Datagrams are worthless late, so past this backlog they are dropped.
	datagramBacklog = 512 << 10
	// The browser stops at 1 MB unacknowledged; past this it is not playing by
	// the rules.
	maxQueued = 8 << 20
	// What fits one QUIC packet on any path.
	maxDatagram = 1150
)

var (
	target   string
	started  time.Time
	fromGame atomic.Int64
	session  atomic.Pointer[webtransport.Session]

	output sync.Mutex
	stdout = bufio.NewWriter(os.Stdout)

	flow    sync.Mutex
	drained = sync.NewCond(&flow)
	unacked int

	queued    atomic.Int64
	incoming  sync.Map // uint32 -> *webtransport.ReceiveStream
	datagrams = make(chan []byte, 64)

	ending sync.Once
)

func send(kind byte, parts ...[]byte) {
	size := 1
	for _, part := range parts {
		size += len(part)
	}
	if kind != ack && kind != failed {
		flow.Lock()
		unacked += size
		flow.Unlock()
	}
	output.Lock()
	defer output.Unlock()
	stdout.Write(binary.BigEndian.AppendUint32(nil, uint32(size)))
	stdout.WriteByte(kind)
	for _, part := range parts {
		stdout.Write(part)
	}
	if stdout.Flush() != nil {
		os.Exit(1)
	}
}

func number(n uint32) []byte { return binary.BigEndian.AppendUint32(nil, n) }

func backlog() int {
	flow.Lock()
	defer flow.Unlock()
	return unacked
}

func waitForRoom() {
	flow.Lock()
	defer flow.Unlock()
	for unacked > window {
		drained.Wait()
	}
}

// exit logs why the connection ended, runs last words, and leaves. Only the
// first reason counts; later callers wait here for the process to die.
func exit(why string, last func()) {
	ending.Do(func() {
		if target != "" {
			fmt.Fprintf(os.Stderr, "[webblox] relay %s: %s (after %.1fs, %d messages from the game server)\n",
				target, why, time.Since(started).Seconds(), fromGame.Load())
		}
		if last != nil {
			last()
		}
		os.Exit(0)
	})
	select {}
}

func fail(reason string) {
	exit(reason, func() { send(failed, []byte(reason)) })
}

func closeGame(code uint32, reason string) {
	if current := session.Load(); current != nil {
		current.CloseWithError(webtransport.SessionErrorCode(code), reason)
		// The close is sent in the background.
		time.Sleep(100 * time.Millisecond)
	}
}

// A stream the browser is sending, queued so that a slow game server never
// stops the input being read.
type sender struct {
	mu     sync.Mutex
	more   *sync.Cond
	queue  [][]byte
	last   byte // fin or reset, once the browser is done with the stream
	opened chan struct{}
}

func (s *sender) add(part []byte, last byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if part != nil {
		s.queue = append(s.queue, part)
	}
	s.last = last
	s.more.Signal()
}

// `before` is closed once the stream the browser opened ahead of this one
// exists: as in a browser, the game server sees them in that order.
func (s *sender) run(current *webtransport.Session, id uint32, before <-chan struct{}) {
	<-before
	stream, err := current.OpenUniStreamSync(context.Background())
	close(s.opened)
	if err != nil {
		send(stop, number(id))
	}
	for {
		s.mu.Lock()
		for len(s.queue) == 0 && s.last == 0 {
			s.more.Wait()
		}
		if s.last == reset || len(s.queue) == 0 {
			last := s.last
			s.mu.Unlock()
			if stream != nil && last == reset {
				stream.CancelWrite(0)
			} else if stream != nil {
				stream.Close()
			}
			return
		}
		part := s.queue[0]
		s.queue = s.queue[1:]
		s.mu.Unlock()
		if stream != nil {
			if _, err := stream.Write(part); err != nil {
				send(stop, number(id))
				stream = nil
			}
		}
		// Acknowledged even when dropped, or the browser's window never reopens.
		queued.Add(-int64(len(part)))
		send(ack, number(uint32(len(part))))
	}
}

// Reads the browser's frames until it closes the connection or goes away.
func input(stdin *bufio.Reader) {
	outgoing := map[uint32]*sender{}
	first := make(chan struct{})
	close(first)
	var previous <-chan struct{} = first
	for {
		frame, err := message(stdin)
		if errors.Is(err, io.EOF) {
			exit("the browser left", func() { closeGame(0, "") })
		}
		if err != nil || len(frame) == 0 {
			fail("bad frame")
		}
		kind := frame[0]
		if kind == datagram {
			select {
			case datagrams <- frame[1:]:
			default:
			}
			continue
		}
		if len(frame) < 5 {
			fail("bad frame")
		}
		id := binary.BigEndian.Uint32(frame[1:])
		current := session.Load()
		switch {
		case kind == ack:
			flow.Lock()
			unacked -= int(id)
			drained.Broadcast()
			flow.Unlock()
		case kind == closed:
			reason := string(frame[5:])
			exit(fmt.Sprintf("the browser closed it: %d %s", id, reason), func() { closeGame(id, reason) })
		case current == nil:
			fail("not connected")
		case kind == stop:
			if stream, ok := incoming.Load(id); ok {
				stream.(*webtransport.ReceiveStream).CancelRead(0)
			}
		case kind == open:
			s := &sender{opened: make(chan struct{})}
			s.more = sync.NewCond(&s.mu)
			outgoing[id] = s
			go s.run(current, id, previous)
			previous = s.opened
		default:
			s, ok := outgoing[id]
			if !ok {
				continue
			}
			if kind == data {
				if queued.Add(int64(len(frame)-5)) > maxQueued {
					fail("too much unsent data")
				}
				s.add(frame[5:], 0)
			} else {
				s.add(nil, kind)
				delete(outgoing, id)
			}
		}
	}
}

func message(stdin *bufio.Reader) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(stdin, header[:]); err != nil {
		return nil, err
	}
	size := binary.BigEndian.Uint32(header[:])
	if size > chunk+5 {
		return nil, errors.New("message too large")
	}
	body := make([]byte, size)
	_, err := io.ReadFull(stdin, body)
	return body, err
}

func readStream(current *webtransport.Session, id uint32, stream *webtransport.ReceiveStream) {
	defer incoming.Delete(id)
	buffer := make([]byte, 32<<10)
	for {
		waitForRoom()
		n, err := stream.Read(buffer)
		if n > 0 {
			fromGame.Add(1)
			send(data, number(id), buffer[:n])
		}
		if errors.Is(err, io.EOF) {
			send(fin, number(id))
			return
		}
		if err != nil {
			// When the whole session ended, `closed` says so.
			if current.Context().Err() == nil {
				send(reset, number(id))
			}
			return
		}
	}
}

func dial(address string, hashes [][]byte) (*webtransport.Session, error) {
	config := &tls.Config{NextProtos: []string{"h3"}}
	// serverCertificateHashes: the certificate is pinned instead of chained.
	if len(hashes) > 0 {
		config.InsecureSkipVerify = true
		config.VerifyPeerCertificate = func(certificates [][]byte, _ [][]*x509.Certificate) error {
			sum := sha256.Sum256(certificates[0])
			for _, hash := range hashes {
				if bytes.Equal(hash, sum[:]) {
					return nil
				}
			}
			return errors.New("the certificate matches none of the given hashes")
		}
	}
	dialer := webtransport.Dialer{
		TLSClientConfig: config,
		QUICConfig:      &quic.Config{EnableDatagrams: true, KeepAlivePeriod: 5 * time.Second},
	}
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	_, current, err := dialer.Dial(ctx, address, http.Header{"Origin": {origin}})
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return nil, fmt.Errorf("no answer in %s (is UDP blocked on the server?)", connectTimeout)
	}
	return current, err
}

func main() {
	stdin := bufio.NewReader(os.Stdin)
	var request struct {
		URL    string
		Hashes [][]byte
	}
	first, err := message(stdin)
	if err != nil || json.Unmarshal(first, &request) != nil {
		fail("bad request")
	}
	address, err := url.Parse(request.URL)
	if err != nil {
		fail("bad request")
	}
	target, started = address.Host, time.Now()
	fmt.Fprintf(os.Stderr, "[webblox] relay %s: connecting\n", target)
	// Already reading, to notice a browser that gives up while this connects.
	go input(stdin)

	current, err := dial(request.URL, request.Hashes)
	if err != nil {
		fail(err.Error())
	}
	session.Store(current)
	send(ready, number(maxDatagram))
	fmt.Fprintf(os.Stderr, "[webblox] relay %s: connected in %.1fs\n", target, time.Since(started).Seconds())

	go func() {
		for part := range datagrams {
			current.SendDatagram(part)
		}
	}()
	go func() {
		for {
			part, err := current.ReceiveDatagram(context.Background())
			if err != nil {
				return
			}
			fromGame.Add(1)
			if backlog() < datagramBacklog {
				send(datagram, part)
			}
		}
	}()
	for id := uint32(1); ; id++ {
		stream, err := current.AcceptUniStream(context.Background())
		if err != nil {
			var closing *webtransport.SessionError
			if errors.As(err, &closing) && closing.Remote {
				exit(fmt.Sprintf("the game server closed it: %d %s", closing.ErrorCode, closing.Message), func() {
					send(closed, number(uint32(closing.ErrorCode)), []byte(closing.Message))
				})
			}
			fail("connection lost: " + err.Error())
		}
		// Announced here, so the browser gets the streams in the order they came.
		incoming.Store(id, stream)
		send(open, number(id))
		go readStream(current, id, stream)
	}
}
