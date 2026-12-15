# backlog-agent-runner の決定事項

- [常駐プロセスが依頼ごとにコンテナを起動する](0001-resident-process-launches-container-per-request.md) — 常駐プロセスの動かし方や、依頼を受けてから実行するまでの流れを変える前に読む
- [依頼は常駐プロセスが Backlog をポーリングして取りに行く](0002-poll-backlog-for-requests.md) — 依頼の受け付け方、Backlog を見に行く間隔、Backlog API の呼び方を変える前に読む
- [依頼ごとの環境は使い捨てにし、同じ課題でも作り直す](0003-disposable-environment-per-request.md) — コンテナや作業ディレクトリを残す、使い回す、作り方を変える前に読む
- [エージェントに記憶を持たせず、Backlog を経緯にする](0004-no-agent-memory.md) — 会話の再開、作業をまたぐメモ、エージェントの記憶の仕組みを足す前に読む
