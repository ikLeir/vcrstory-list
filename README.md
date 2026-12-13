# VCR STORY 配信一覧サイト — 作業ルール

このフォルダは、VCR STORY の配信（YouTube / Twitch）を一覧で表示するサイトを作るための作業場所です。
人も AI（Claude）も、作業の前にこのルールを読んでください。

## 場所

| 物 | 場所 |
|---|---|
| 全体の設定（サイト名・既定のイベント・取得の上限など） | `config/settings.json` |
| イベントごとの設定（開催期間・キーワード・参加者の同期元など）。1ファイル = 1イベント | `config/events/*.json` |
| 参加者リスト（VCR STORY 用） | `config/participants.json` |
| 参加者の組織（警察・救急隊など）と、タイトルから推測する言葉 | `config/orgs.json` |
| メニューの「新着動画」タブ（1セクション = 1タブ） | `config/feeds.json` |
| 閉じていても通知する配信者（Discord / ntfy） | GitHub の Secret `NOTIFY_CONFIG`（非公開） |
| 配信情報を取得・通知するスクリプト | `scripts/fetch.mjs` |
| サイト本体（スマホ対応ページ） | `public/`（`index.html` / `app.js` / `common.js` / `style.css` / `sw.js`） |
| まとめて見る（マルチビュー） | `public/multi.html` / `public/multi.js` |
| 自動更新・公開の設定（GitHub Actions） | `.github/workflows/update.yml` |
| 作業記録 | `作業記録/`（GitHub には上げない） |

---

## 必須の作業ルール

### 1. 許可なくファイルの編集・作成・削除を行わないこと
- ファイルやフォルダの編集・作成・削除・名前の変更・移動・上書きは、事前に許可を取ってから行う。
- 許可を取る時は「どのファイルを・どう変えるか・なぜ」を伝える。
- 一度の許可は、その作業にだけ使う。
- 読む・調べるだけなら許可は要らない。
- 例外：作業記録（4.）の作成・追記は許可なしで行ってよい。

### 2. セキュリティ上危険な操作を行う場合は報告すること
- 削除・一括変更・上書きなど、元に戻せない操作
- ソフトのインストール、PC やアプリの設定変更、管理者権限が要る操作
- ダウンロードしたファイルや、中身を確認していないスクリプトの実行
- トークン・パスワード・APIキーを含むファイルの扱い
- PC やアプリの再起動・終了

上のような操作は、実行前に内容と危険性を報告して了承を得る。迷ったら危険とみなす。

### 3. 許可なく外部に情報を渡さないこと
- ファイルの中身・個人情報・プロジェクトの情報を、許可なく外部のサービスに送らない。
- 個人情報、トークン・パスワード、配布を禁止されている物は、特に外に出さない。
- 送る必要がある時は「何を・どこに・なぜ」を伝えて許可を取る。

### 4. 作業記録を残すこと
- 作業記録のファイルが無ければ `作業記録\YYYY-MM-DD.md`（その日の日付）を作る。
- 同じ日はそのファイルに追記する。
- 時刻・頼まれたこと・行った作業（変えたファイル名）・結果・残りを書く。
- 秘密の情報や個人情報は書かない。

---

## よくある禁止事項

### 秘密の情報
- YouTube の APIキー、Twitch の Client Secret を、ファイル・ログ・チャット・Web に貼らない。
- APIキーは GitHub の「Secrets」にだけ入れる。設定ファイルやスクリプトに直接書かない。

### 公開リポジトリについて
- このリポジトリは公開（Public）。通知する配信者のリストなど、見られたくない物はファイルに書かず Secrets に入れる。

### ファイルの扱い
- 既存のファイルを勝手に上書きしない。
- 大事なフォルダを勝手に移動・名前変更しない。

### 配布・ライセンス
- 配信のサムネイル・アイコンは各配信者の物。サイトでは YouTube / Twitch が出している画像を表示するだけにし、保存・再配布しない。

---

## しくみ

```
GitHub Actions（10分ごとに自動実行）
  ├ 参加者: config/participants.json ＋ VCR STORY Directory（10分ごとに同期）
  ├ YouTube: 参加者チャンネルの RSS で最新動画を取得 → API でライブ中/配信予定か判定
  ├ Twitch : 参加者の配信状況を API で取得
  ├ VCR STORY の配信かを判定
  ├ 新しく始まった配信を Discord / ntfy に通知（Secret NOTIFY_CONFIG の配信者だけ）
  └ data.json を作り、public/ と一緒に GitHub Pages に公開
ページ（スマホ可）が data.json を1分ごとに読み直して表示・通知
```

### ページの機能
- **☰ メニュー**：イベントの切り替え、アーカイブ、切り抜き（Twitch クリップ）、新着動画、通知設定。
- **☆ タブ**：☆ を付けた人を「配信中 → 予定 → オフライン」の順にまとめて表示。
- **組織の絞り込み**：配信中・予定・参加者・アーカイブで、警察・救急隊などの組織ごとに絞り込める。
- **アーカイブ**：終わった配信（YouTube のアーカイブ・Twitch の VOD）を直近数日分。「☆ の人だけ」にできる。
- **切り抜き**：参加者の Twitch クリップ（直近48時間・再生数順、約1時間ごとに更新）。
- **配信中 / 予定**：配信カードの一覧。キーワードが無い配信は下の「キーワード無し」に出る。
- **参加者**：全参加者を1行ずつ表示。検索、所属での絞り込み、並び替え（配信中・視聴者数・名前・所属）。
- **☆**：配信開始を通知する配信者に追加。**＋**：まとめて見るに追加。
- **まとめて見る**：選んだ配信を1画面で同時に再生（スマホ4つ・PC9つまで。音はミュートで開始）。
- **通知**：☆ の一覧、ブラウザ通知の設定、`NOTIFY_CONFIG` 用の内容をコピーするボタン。

### 参加者データの出典
- 参加者は [VCR STORY Directory](https://vcrstory-directory.vcrstory-directory.workers.dev/) の公開データを10分に1回読み込んで、自動で追加している（本人の X か配信で参加を確認した人だけが載っている一覧）。
- 読めない時や形式が変わった時は、前回の内容と `config/participants.json` を使う。手元のリストの方が優先される。
- サイトの下に出典を表示している。

### API の使用量（YouTube の1日の無料枠は 10,000）
- 1回の実行で約20ユニット × 1日144回 ≒ 3,000 ユニット。
- `@ハンドル` のチャンネルIDへの変換結果は GitHub Actions のキャッシュに保存し、2回目からは使用量を消費しない。
- RSS が読めない時の予備の取得は、1回あたり最大20チャンネル（`playlistFallbackMax`）。

### VCR STORY の配信の判定（`config/settings.json`）
1. タイトルに `keywords`（VCR など）がある → いつでも対象
2. 開催期間中（`eventStart`〜`eventEnd`）で、タイトルに `eventKeywords`（GTA など）がある → 対象
3. 開催期間中で、Twitch のカテゴリが `twitchGames`（Grand Theft Auto V）→ 対象（タイトルにキーワードが無い Twitch 配信の対策）
4. どれにも当たらない参加者の配信は「判定外」タブに出る（見落とし防止）

### 通知
- **ページを開いている間**：☆ を付けた配信者の配信が始まると、ブラウザ通知と画面内のお知らせを出す。iPhone はホーム画面に追加してから開く。☆ はその端末のブラウザにだけ保存される。
- **閉じていても（Discord / ntfy）**：GitHub Actions が、Secret `NOTIFY_CONFIG` に入れた配信者の配信開始を送る（公開リポジトリに置かないので、リストは他の人に見えない）。
  - `members`：通知する配信者の名前のリスト。サイトの「通知」タブの「内容をコピー」で作れる。
  - `all`：`true` で全員を通知。`includeUnmatched`：`true` でキーワード無しの配信も通知。
  - 一度に大量に始まった時は、1回あたり8件まで送り、残りは「ほか○人」とまとめる。
  - 初回の実行や、キャッシュが消えた直後は、一斉通知を避けるために送らない。

---

## 公開までの手順

### 1. YouTube Data API キーを取る
1. Google Cloud Console（console.cloud.google.com）にログインし、新しいプロジェクトを作る。
2. 「API とサービス」→「ライブラリ」で **YouTube Data API v3** を有効にする。
3. 「認証情報」→「認証情報を作成」→「API キー」。
4. 作ったキーを「キーを制限」→ API の制限で **YouTube Data API v3** だけにする。

### 2. Twitch のアプリ登録をする
1. dev.twitch.tv/console に Twitch アカウントでログインする（2段階認証の設定が必要）。
2. 「アプリケーションを登録」→ 名前は自由、OAuth のリダイレクト URL は `http://localhost`、カテゴリは「Website Integration」、クライアントタイプは「機密」。
3. 作ったアプリの「管理」で **Client ID** を確認し、「新しい秘密」で **Client Secret** を作る。

### 3. GitHub で公開する
1. GitHub で新しい **Public** リポジトリを作る（無料プランの GitHub Pages は Public が必要）。
2. このフォルダの中身を上げる（`作業記録/` は上げない）。
3. リポジトリの Settings → Secrets and variables → Actions → New repository secret で次を登録する。
   - `YOUTUBE_API_KEY`
   - `TWITCH_CLIENT_ID`
   - `TWITCH_CLIENT_SECRET`
   - `DISCORD_WEBHOOK_URL`（Discord に通知する場合。下の 4. 参照）
   - `NTFY_TOPIC`（ntfy に通知する場合。下の 5. 参照）
   - `NOTIFY_CONFIG`（通知する配信者のリスト。下の 6. 参照）
4. Settings → Pages → Source を **GitHub Actions** にする。
5. Actions タブ →「配信情報を更新して公開」→ Run workflow で1回実行する。
6. `https://（ユーザー名）.github.io/（リポジトリ名）/` をスマホで開く。

### 4. Discord に通知する（任意）
1. 自分の Discord サーバーに通知用のチャンネルを作る。
2. チャンネルの設定（歯車）→ 連携サービス → ウェブフック → 新しいウェブフック → 「ウェブフックURLをコピー」。
3. GitHub の Secrets に `DISCORD_WEBHOOK_URL` として登録する（URL を知っている人は誰でも投稿できるので、他には貼らない）。

### 5. ntfy アプリに通知する（任意）
1. スマホに ntfy アプリ（無料）を入れる。
2. 他人と被らない、推測されにくいトピック名を決める（例：英数字20文字くらいのランダムな文字列）。トピック名を知っている人は誰でも読めるので、合言葉と同じように扱う。
3. ntfy アプリで「+」→ そのトピック名を登録する。
4. GitHub の Secrets に `NTFY_TOPIC` として同じトピック名を登録する。

### 6. 通知する配信者を決める
1. サイトの ☆ で配信者を選ぶ →「通知」タブ →「内容をコピー」。
2. GitHub の Settings → Secrets and variables → Actions で `NOTIFY_CONFIG` を作る（2回目からは鉛筆ボタンで中身を貼り替える）。

### 中継役（Cloudflare Workers・無料）
- プログラムは `worker/relay.js`。Cloudflare の画面に貼り付けて使う。URL は `public/relay-config.js` の `RELAY_URL` に書く。
- やること：① ↻・引っ張る・タブのダブルタップで、その場の最新（Twitch 全員・YouTube の配信中/予約枠）を返す（120秒使い回す）② 6分ごとに GitHub の取得を起動する ③ ロック画面の通知（Web プッシュ）を送る。
- Cloudflare に登録する物：シークレット `TWITCH_CLIENT_ID` `TWITCH_CLIENT_SECRET` `YOUTUBE_API_KEY` `GH_TOKEN`、変数 `SITE_URL` `GH_REPO`、KV（名前 `KV`）、Cron `*/6 * * * *`。
- **無料プランのまま使う。支払い方法を登録しない。** 上限を超えても止まるだけで課金はされない。
- `GH_TOKEN` は GitHub の Fine-grained token で、このリポジトリだけ・Actions の Read and write だけにする。

### イベントを追加する（VCR RUST など）
1. `config/events/vcr-story-2026-12.json` をコピーして、`config/events/新しいid.json` を作る（id は英小文字・数字・ハイフンだけ）。
2. `id`・`title`・`start`・`end`・`keywords`・`twitchGames` などを書きかえる。
3. 参加者リストを別に用意して `participantsFile` に書く（Directory のような一覧サイトがあれば `directory` に書く）。
4. 開催期間の前後1日（`activeBufferHours`）だけ取得する。終わったイベントは最後の内容のまま、メニューから見られる。
5. 既定で開くイベントは `config/settings.json` の `defaultEvent`。

### 組織（警察・救急隊など）
- `config/orgs.json` の `members` に書いた人は、その組織に確定。
- 書いていない人は、配信タイトルに `keywords` が入っていたら推測で表示（「警察?」のように ? 付き）。
- X（Twitter）からの自動収集は、X の API が有料で、ログインなしの読み取りは規約違反のためしていない。X で見た情報は手で `members` に足す。
- ネタバレ防止のため、ギャングは名前を出さず大分類だけにする。

### 新着動画のタブを追加する
- `config/feeds.json` の `sections` に1つ足すと、メニューにタブが1つ増える。
- `channels` に YouTube のチャンネルID・@ハンドル・URL、`keywords` に絞り込みの言葉（空なら全部）。RSS なので API の無料枠はほぼ使わない。

### 参加者を追加・修正する
Directory に載った人は自動で追加される。載っていない人を足したい時や、直したい時は次のとおり。
`config/participants.json` に1行足す。
- `youtube`: `UC` で始まるチャンネルID、`@ハンドル`、またはチャンネルの URL
- `twitch`: twitch.tv/ の後ろの名前
