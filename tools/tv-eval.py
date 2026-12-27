#!/usr/bin/env python3
"""Evaluate JavaScript in the app running on a webOS TV in developer mode.

webOS exposes the Chrome DevTools protocol on port 9998. This talks to it
with nothing but the standard library.

    tools/tv-eval.py 192.168.1.20 'document.title'
    tools/tv-eval.py 192.168.1.20 --file snippet.js
    tools/tv-eval.py 192.168.1.20 --console 10   # print console for 10 s

The expression may use await; its value is printed as JSON.
SPDX-License-Identifier: GPL-3.0-or-later
"""
import argparse
import base64
import json
import os
import socket
import struct
import sys
import time
import urllib.request

APP_URL_PART = 'com.hawebos.app/'


def find_page(host, match):
    with urllib.request.urlopen('http://%s:9998/json/list' % host, timeout=5) as r:
        pages = json.load(r)
    for p in pages:
        if p.get('type') == 'page' and match in p.get('url', ''):
            return p['webSocketDebuggerUrl']
    sys.exit('no page matching %r; open pages:\n  %s' % (match, '\n  '.join(p.get('url', '') for p in pages)))


class WS:
    def __init__(self, url):
        assert url.startswith('ws://')
        hostport, path = url[5:].split('/', 1)
        host, port = (hostport.split(':') + ['80'])[:2]
        self.s = socket.create_connection((host, int(port)), timeout=30)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(('GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                        'Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n' % (path, hostport, key)).encode())
        buf = b''
        while b'\r\n\r\n' not in buf:
            buf += self.s.recv(4096)
        head, self.rest = buf.split(b'\r\n\r\n', 1)
        if b' 101 ' not in head.split(b'\r\n')[0]:
            sys.exit('handshake failed: %r' % head[:200])

    def send(self, text):
        data = text.encode()
        mask = os.urandom(4)
        n = len(data)
        hdr = bytes([0x81])
        if n < 126:
            hdr += bytes([0x80 | n])
        elif n < 65536:
            hdr += bytes([0x80 | 126]) + struct.pack('>H', n)
        else:
            hdr += bytes([0x80 | 127]) + struct.pack('>Q', n)
        self.s.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read(self, n):
        while len(self.rest) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise EOFError
            self.rest += chunk
        out, self.rest = self.rest[:n], self.rest[n:]
        return out

    def recv(self):
        msg = b''
        while True:
            b1, b2 = self._read(2)
            n = b2 & 0x7f
            if n == 126:
                n = struct.unpack('>H', self._read(2))[0]
            elif n == 127:
                n = struct.unpack('>Q', self._read(8))[0]
            payload = self._read(n)
            msg += payload
            if b1 & 0x80:
                return msg.decode('utf-8', 'replace')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('host')
    ap.add_argument('expr', nargs='?')
    ap.add_argument('--file')
    ap.add_argument('--page', default=APP_URL_PART, help='substring of the page URL')
    ap.add_argument('--console', type=float, help='print console messages for N seconds')
    ap.add_argument('--reload', action='store_true', help='reload the page first')
    a = ap.parse_args()

    ws = WS(find_page(a.host, a.page))
    seq = [0]

    def call(method, params=None):
        seq[0] += 1
        ws.send(json.dumps({'id': seq[0], 'method': method, 'params': params or {}}))
        while True:
            m = json.loads(ws.recv())
            if m.get('id') == seq[0]:
                return m
            print_event(m)

    def print_event(m):
        if m.get('method') == 'Runtime.consoleAPICalled':
            p = m['params']
            vals = [x.get('value', x.get('description', '')) for x in p.get('args', [])]
            print('[console.%s] %s' % (p.get('type'), ' '.join(str(v) for v in vals)))
        elif m.get('method') == 'Runtime.exceptionThrown':
            d = m['params']['exceptionDetails']
            print('[exception] %s %s' % (d.get('text'), (d.get('exception') or {}).get('description', '')))

    if a.reload:
        call('Page.reload', {'ignoreCache': True})
        time.sleep(3)
    expr = open(a.file).read() if a.file else a.expr
    if expr:
        r = call('Runtime.evaluate', {'expression': '(async () => (%s))()' % expr if not a.file else '(async () => {%s})()' % expr,
                                      'awaitPromise': True, 'returnByValue': True, 'timeout': 60000})
        res = r.get('result', {})
        if 'exceptionDetails' in res:
            print('error:', res['exceptionDetails'].get('exception', {}).get('description') or res['exceptionDetails'].get('text'))
            sys.exit(1)
        print(json.dumps(res.get('result', {}).get('value'), ensure_ascii=False, indent=1))
    if a.console:
        call('Runtime.enable')
        ws.s.settimeout(a.console)
        end = time.time() + a.console
        try:
            while time.time() < end:
                print_event(json.loads(ws.recv()))
        except (socket.timeout, EOFError):
            pass


if __name__ == '__main__':
    main()
