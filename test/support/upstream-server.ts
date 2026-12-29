import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

const A = 1;
const PTR = 12;
const AAAA = 28;
const ipv4 = (address: string) => Buffer.from(address.split('.').map(Number));
const domain = (name: string) => Buffer.concat([
  ...name.split('.').map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0]),
]);
const records: Record<string, { type: number; data: Buffer[] }> = {
  'mixed.test': { type: A, data: [ipv4('93.184.215.14'), ipv4('10.0.0.5')] },
  'private.test': { type: A, data: [ipv4('192.168.0.1')] },
  'azure.test': { type: A, data: [ipv4('168.63.129.16')] },
  'mapped.test': { type: AAAA, data: [Buffer.from('00000000000000000000ffff0a000005', 'hex')] },
  'ula.test': { type: AAAA, data: [Buffer.from('fd000000000000000000000000000001', 'hex')] },
  '14.215.184.93.in-addr.arpa': { type: PTR, data: [domain('registry.npmjs.org')] },
};

async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
  let size = 0;
  for await (const chunk of request) size += chunk.length;
  console.log(`要求 ${request.method} ${request.headers.host} ${request.url}`);
  if (request.url?.endsWith('?stream')) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let part = 1; part <= 4; part += 1) {
      response.write(`data: ${part}\n\n`);
      await sleep(500);
    }
    response.end();
  } else if (request.url?.endsWith('?429')) {
    response.writeHead(429, { 'retry-after': '7' }).end('{"error":"rate_limit"}');
  } else {
    response.end(JSON.stringify({ method: request.method, path: request.url, headers: request.headers, size }));
  }
}

const tls = { key: readFileSync('/certificate/key.pem'), cert: readFileSync('/certificate/cert.pem') };
createHttpsServer(tls, (...exchange) => void respond(...exchange)).listen(443);
createHttpServer((...exchange) => void respond(...exchange)).listen(80);

const dns = createSocket('udp4');
dns.on('message', (query, { address, port }) => {
  const labels: string[] = [];
  let end = 12;
  while (query[end]) {
    labels.push(query.toString('latin1', end + 1, end + 1 + query[end]!));
    end += query[end]! + 1;
  }
  const name = labels.join('.').toLowerCase();
  const type = query.readUInt16BE(end + 1);
  console.log(`DNS ${type} ${name}`);

  const record = records[name];
  const data = record?.type === type ? record.data : [];
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(data.length, 6);
  header.writeUInt32BE(0, 8);
  const answers = data.map((each) => {
    const fixed = Buffer.alloc(12);
    fixed.writeUInt16BE(0xc00c, 0);
    fixed.writeUInt16BE(type, 2);
    fixed.writeUInt16BE(1, 4);
    fixed.writeUInt32BE(60, 6);
    fixed.writeUInt16BE(each.length, 10);
    return Buffer.concat([fixed, each]);
  });
  dns.send(Buffer.concat([header, query.subarray(12, end + 5), ...answers]), port, address);
});
dns.bind(53, () => console.log('ready'));
