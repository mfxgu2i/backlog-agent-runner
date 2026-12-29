# backlog-agent-runner の決定事項

- [常駐プロセスが依頼ごとにサンドボックスを起動する](0001-resident-process-launches-sandbox-per-request.md) — 常駐プロセスの動かし方や、依頼を受けてから実行するまでの流れを変える前に読む
- [依頼は常駐プロセスが Backlog をポーリングして取りに行く](0002-poll-backlog-for-requests.md) — 依頼の受け付け方・Backlog を見に行く間隔・Backlog API の呼び方を変える前に読む
- [サンドボックスには Docker コンテナを使う](0003-use-docker-container-as-sandbox.md) — エージェントを隔離する方法や、コンテナに与える権限とフォルダを変える前に読む
- [依頼をまたいで環境も記憶も持ち越さず、引き継ぐ内容は Backlog にだけ残す](0004-nothing-carried-over-between-requests.md) — サンドボックスや作業ディレクトリ、会話の履歴やメモなど、依頼をまたいで何かを残す前に読む
- [コンテナには、Backlog の認証情報も LLM の API キーも渡さない](0005-no-backlog-credentials-in-container.md) — コンテナに渡す値・Backlog の読み書きの担当・Backlog Git の取得と push の担当を変える前に読む
- [コンテナからの通信はプロキシで制限し、通信先をプロジェクトごとに設定できるようにする](0006-restrict-traffic-via-proxy.md) — コンテナからの通信先や、通信を制限する方法を変える前に読む
- [ハーネスは1つに決め、固有の処理をベースイメージの中に閉じ込める](0007-harness-chosen-by-image-via-run-agent.md) — ハーネスに固有の処理を加える前や、ハーネス・コンテナの起動の仕方・イメージに求めることを変える前に読む
- [エージェントの作業ルールは、ハーネスのシステムプロンプトに入れて渡す](0008-common-rules-in-system-prompt.md) — エージェントへの指示の渡し方や、作業ルールの置き場所を変える前に読む
- [proposed] [エージェントからの要求と応答を、コンテナと受け渡す方法を決める](0009-exchange-between-agent-and-daemon.md) — 常駐プロセスへの要求とその応答を、コンテナと受け渡す方法を変える前に読む
- [エージェントから常駐プロセスへの要求は、コンテナの MCP のサーバーが取り次ぎ、処理は常駐プロセスが持つ](0010-agent-daemon-exchange-via-mcp-relay.md) — エージェントが常駐プロセスに頼む処理や、そのためのツールを追加する前に読む
- [常駐プロセスは OS の機能に登録し、動かすユーザーの権限で常駐させる](0013-register-daemon-with-os-per-user.md) — 常駐プロセスを動かす場所や権限、常駐させる方法を変える前に読む
- [Lint には Oxlint を使い、Claude Code が作業を終えるときに型検査と一緒に実行する](0014-lint-with-oxlint-on-stop.md) — Lint やフォーマッタのツールとルール、型検査や Lint を自動で実行するタイミングを変える前に読む
- [エージェントが変えたリポジトリとコードは、常駐マシンで直接扱わず、作業とは別の使い捨てのコンテナで扱う](0015-handle-agent-changes-in-separate-containers.md) — エージェントのコミットの取り出し方や検証の動かし方、常駐マシンで動かす Git の処理を変える前に読む
- [エージェントには、依頼された課題と同じプロジェクトの Backlog の情報だけを読ませる](0016-search-only-within-same-project.md) — エージェントに読ませる Backlog の情報の範囲や、その範囲を制限する方法を変える前に読む
- [ベースイメージは完成品を配らず、ユーザーのマシンでビルドする](0017-build-base-image-on-user-machine.md) — ベースイメージの配り方や、ビルドする場所を変える前に読む
