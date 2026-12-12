// Fetch's forbidden non-privileged ports (https://fetch.spec.whatwg.org/#port-blocking).
// Windows can allocate these to listen(0) when the dynamic range starts at 1024.
// Choose another loopback listener, never disable a client's network checks.
const blocked = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
export function usableHttpPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535 && !blocked.has(port);
}

export async function listenLocalHttp(server) {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    if (usableHttpPort(server.address()?.port)) return;
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  throw new Error('No usable loopback HTTP port allocated; check the system dynamic port range');
}
