# Disco Stash

友人向けの招待制 Matrix コミュニティを、WSL2 または Linux の中で試すためのリポジトリ。公式の [Element Server Suite Community 26.12.4](https://github.com/element-hq/ess-helm/releases/tag/26.12.4) を使う。

**現在はローカル検証用。** 公開サーバーへのデプロイ、外部連合、一般登録、添付ファイルの受け入れは行わない。検証データには実際の個人情報を使わない。文字チャットは運営が確認できる設定で、通信にはTLSを使う。

```mermaid
flowchart TD
  E["Element Web"] --> A["MAS 登録・認証"]
  E --> S["Synapse 投稿・参加"]
  S --> P["招待制御・添付拒否"]
  S --> J["MatrixRTC 参加確認"]
  J --> L["LiveKit SFU"]
  E <-->|"音声・画面"| L
  S --> D["PostgreSQL"]
  A --> D
```

## 初回起動

対象は x86_64 Linux または Ubuntu on WSL2。Docker Engine（Linux コンテナ）、Python 3.11 以上、bash、curl、OpenSSL 3、tar、sha256sum、sha512sum を用意する。Docker Desktop を使う場合は対象ディストリビューションの WSL Integration を有効にする。Windows のマウント先を避け、WSL のホーム以下で実行する。

```bash
git clone https://github.com/tanku3080/disco_stash.git
cd disco_stash
bash scripts/start.sh
```

起動せずに Docker と前提コマンドだけを調べるには `bash scripts/start.sh --check` を使う。ローカルの Unix ソケットを使う Docker が対象。Helm・k3d・kubectl は配布元のハッシュと照合してから `.local/bin` に配置する。起動先は専用クラスタ `disco-lab`。Kubernetes 設定は `.local/kubeconfig` に分離する。ローカルで TCP 443、16443、30001 と UDP 30002 を使用する。ルーターの設定変更は不要。

`bootstrap` は管理作業専用のパスワードなしのアカウント `steward` と部屋を作成する。Synapse 全体の管理者権限は付けない。再実行すると既存の部屋を確認して不足するリンクを補う。予期しない権限や重複を検出すると停止する。

## 利用者を招待する

1. 検証PCのブラウザから下記ホスト名をループバックに解決できるようにする。Windows の場合は管理者権限で `C:\Windows\System32\drivers\etc\hosts` に下の1行を追加する。CLI だけの検証では不要。CI では使い捨てのランナーに通話用ホスト名を一時登録する。

   ```text
   127.0.0.1 disco.test chat.disco.test matrix.disco.test account.disco.test mrtc.disco.test
   ```

2. 手元の検証用ブラウザで、自分の環境が生成した `.local/ca.crt` だけを検証用プロファイルで信頼する。秘密鍵や kubeconfig を共有しない。検証終了時は信頼設定と hosts の追記を戻す。証明書は30日間有効。期限が近づいたら `up` を再実行し、新しい CA を確認する。
3. 端末で次を実行。コードは1回・24時間有効。本人にのみ渡す。利用前に「運営が投稿を確認できる。検証用のデータだけを使う」と伝える。

   ```bash
   python3 scripts/community.py code
   ```

4. 同じPCで [登録画面](https://account.disco.test/register) を開き、ユーザー名、パスワード、コードで登録する。登録だけでは部屋に参加できない。
5. 本人の Matrix ID を確認し、必要な部屋だけを指定する。例では運営ルームを除くすべてに招待する。

   ```bash
   python3 scripts/community.py invite '@alice:disco.test' space notice chat files voice
   ```

6. [Element Web](https://chat.disco.test) にログインし、Space と各部屋の招待を個別に承諾する。途中で失敗した場合は同じ招待コマンドを再実行できる。

| 指定 | ルーム | 初期設定 |
| --- | --- | --- |
| `space` | Disco Stash | 一覧のみ。子ルームへの自動参加なし |
| `notice` | お知らせ | 閲覧用。告知は権限50以上 |
| `chat` | 雑談 | テキスト、返信、編集、取り消し |
| `files` | 共有 | 検査機能導入まではテキストのみ |
| `voice` | 通話 | MatrixRTC 参加とテキスト |
| 招待コマンド対象外 | 運営 | 一般向け Space にも載せない |

## 停止・再開

```bash
bash scripts/lab.sh probe
bash scripts/lab.sh stop
bash scripts/lab.sh up
```

`stop` はコンテナを停止する。データの永続性はこの検証クラスタの存続に依存する。ローカルの鍵、設定、レンダリング結果はすべて Git 対象外。クラスタを削除するとデータも失うため自動削除しない。

## テストと運用

```bash
python3 -m unittest discover -s tests -v
# Helm のテンプレートも確認する場合
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install PyYAML==6.0.3
bash scripts/tools.sh
PATH="$PWD/.local/bin:$PATH" bash scripts/chart.sh render
```

通常は main への変更と main 宛て PR で、単体試験とチャート検証を1ジョブで実行する。文書のみの変更は除外。同じ参照への連続実行では古いジョブをキャンセルする。[Actions](https://github.com/tanku3080/disco_stash/actions/workflows/ci.yml) の手動実行、または公開時の main のコミットメッセージに `[stack]` があるときだけ、一時クラスタで結合試験を行う。PR でこの追加試験は走らない。

リポジトリの公開範囲にかかわらず、本番の認証情報や鍵は Git 履歴に残さない。将来のデプロイでは Secret 管理と専用権限を使う。リポジトリの非公開化や本番への自動デプロイは設定していない。

[試験範囲と残作業](docs/acceptance.md) ・ [本番ホスト候補](docs/hosting.md)
