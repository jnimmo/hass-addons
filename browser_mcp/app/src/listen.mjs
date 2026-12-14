// Listen on all interfaces, IPv6 and IPv4 ("::" is dual-stack in Node), and
// fall back to IPv4 only when the container has IPv6 switched off entirely.
export function listenAll(server, port) {
  return new Promise((resolve, reject) => {
    const tryHost = (host, fallback) => {
      const onError = (e) => {
        server.off("listening", onListening);
        if (fallback && ["EAFNOSUPPORT", "EADDRNOTAVAIL", "EINVAL"].includes(e.code)) return tryHost(fallback, null);
        reject(e);
      };
      const onListening = () => { server.off("error", onError); resolve(host); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    };
    tryHost("::", "0.0.0.0");
  });
}
