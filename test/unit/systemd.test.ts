import assert from 'node:assert/strict';
import { test } from 'node:test';
import { systemdManager, unitFor } from '../../src/service/systemd.ts';

test('unit の特別な文字を、そのままの文字として書く', () => {
  assert.equal(unitFor({ command: ['/a b/50%/node', '/$c/cli.js', 'start'], path: '/x:/y%z', logFile: '/d e/service.log' }), `[Unit]
Description=backlog-agent-runner

[Service]
ExecStart="/a b/50%%/node" "/$$c/cli.js" "start"
Environment="PATH=/x:/y%%z"
Restart=on-failure
RestartSec=10
TimeoutStopSec=90
KillMode=mixed
StandardOutput=append:/d e/service.log
StandardError=append:/d e/service.log

[Install]
WantedBy=default.target
`);
});

test('引用符と \\ には、\\ を付ける', () => {
  const unit = unitFor({ command: ['/a"b\\c/node'], path: '/x"y\\z', logFile: '/d/service.log' });
  assert.ok(unit.includes('ExecStart="/a\\"b\\\\c/node"\n'), unit);
  assert.ok(unit.includes('Environment="PATH=/x\\"y\\\\z"\n'), unit);
});

test('systemctl がなければ、理由を示して失敗する', async () => {
  const path = process.env.PATH;
  process.env.PATH = '/none';
  try {
    await assert.rejects(systemdManager().assertAvailable(), /systemd のユーザーサービスを使用できません[\s\S]*ENOENT/);
  } finally {
    process.env.PATH = path;
  }
});
