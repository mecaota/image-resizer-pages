# image-converter

VRChat のワールドで使う画像を、読み込める大きさの JPEG に変換する Cloudflare Worker です。画像の URL を渡すと、縦横比を保ったまま 2000×2000 以内に縮小した JPEG を返します。

## 使い方

VRChat の URL 欄（ImagePad など）で、画像の URL の前に `https://resize.pito.run/?src=` を足します。

```
https://resize.pito.run/?src=https://example.com/photo.png?size=large&v=2
```

- `src=` より後ろの全部を画像の URL とみなすので、`?` や `&` が入っていてもそのまま貼れます。URL 全体をエンコードした形も使えます。
- `resize.pito.run` は VRChat の信頼済みドメインではないため、見る人がそれぞれ、VRChat の設定で「Allow Untrusted URLs（信頼されていない URL を許可）」をオンにする必要があります。
- 使えるのは、**同じ IP から直近60分で10回まで**です。キャッシュから返した分と、画像を取得できなかった分も数えます。IPv6 は /64 を1つとみなします。

### 変換の内容

大きさや形式を変えるパラメータはありません。

- 出力は必ず JPEG（品質85）です。JPEG も変換し直します。
- 2000×2000 以内の画像は、拡大も縮小もしません（VRChat の上限は 2048×2048）。
- アニメーションは先頭のフレームだけ、透過した部分は白になります。
- 入力は PNG、JPEG、GIF、WebP、HEIC、TIFF です。大きさの上限は Cloudflare Images に従います（100MB、1億画素、一辺12,000ピクセル）。SVG と AVIF は使えません。
- 画像の URL は https（443番ポート）で、2,048文字までです。IP アドレス、`pito.run`、ローカルのホスト名は使えません。リダイレクトは Cloudflare Images が追います。
- Cloudflare Images からの取得を断るサイトの画像は使えません（Wikimedia Commons など）。

### エラー

`{"error":"コード"}` の JSON で、どれもキャッシュしません（`no-store`）。

| ステータス | `error` | 状況 |
|---|---|---|
| 400 | `invalid_url` | 画像の URL がない、または使えない URL |
| 403 | `request_loop` | Cloudflare Images がこの Worker 自身から画像を取ろうとした |
| 404 | `not_found` | `/` 以外のパス |
| 405 | `method_not_allowed` | GET 以外 |
| 413 | `too_large` | 画像か、変換後の JPEG（20MB まで）が大きすぎる |
| 415 | `unsupported_image` | 画像ではない、または使えない形式 |
| 429 | `rate_limited` | 同じ IP からの回数の上限（`Retry-After` 付き） |
| 502 | `fetch_failed` | 画像を取得できない |
| 502 | `convert_failed` | 変換できない |
| 503 | `daily_limit` | 全体の1日の上限（`Retry-After` 付き。日本時間の9時に戻る） |
| 503 | `monthly_limit` | Cloudflare Images の月の無料枠を使い切った |
| 503 | `unavailable` | 回数を数える Durable Object が応答しない |
| 504 | `timeout` | 取得と変換が10秒で終わらない |

## 構成

Worker 1つ、Cloudflare Images（`fetch` の `cf.image`）、SQLite の Durable Object 1つ（`Limiter`）、Cache API で動きます。実行時の依存パッケージと secret はありません。

要求は次の順に処理します。

1. 入力を確かめます。不正なら、Durable Object を呼ばずに断ります。
2. `Limiter` で IP ごとの回数と、1日の総数を数えます。全拠点で正確に数えるため、インスタンスは1つだけです（`getByName("global")`）。
3. Cache API にあれば返します。キャッシュは拠点ごとで、成功した結果だけを24時間置きます。
4. `Limiter` で、新しい画像の URL を数えます。VRChat では同じ部屋の全員が同じ URL を取りに来るので、同じ日の同じ URL は1種類です。
5. `cf.image` を付けた `fetch` で、画像の取得と変換をまとめて Images に任せます。Images が変換した JPEG だけを返します。

リダイレクト先は確かめられません。`redirect: "manual"` を付けても Images が追うためです。見えるのは JPEG に変換できた画像だけで、Worker 自身に戻る要求は `Via` ヘッダーで断ります。

断った IP は、解除まで Worker のメモリにも覚え、Durable Object を呼ばずに断ります。IP アドレスの記録は、最後の要求から2時間以内に消します。

Worker の手前で応答する Workers Cache（`"cache": { "enabled": true }`）は、回数を数えられなくなるので使いません。

### ログ

画像の URL は残しません。`redact_query_string` で要求のクエリを伏せ、エラーはコードか名前だけを出します。トレースは、Worker が取得した URL を記録するので切っています。

## 上限と費用

Workers と Cloudflare Images の無料枠に収まるように、上限を決めています。Images の枠を超えたときに課金されないかは、アカウントが旧課金のため未確認です。

| 設定（`wrangler.jsonc` の `vars`） | 既定 | 理由 |
|---|---|---|
| `DAILY_IMAGE_LIMIT` | 160 | Images の無料枠は月5,000種類まで（÷31日）。失敗した URL も1種類と数える |
| `DAILY_REQUEST_LIMIT` | 2000 | Durable Objects の無料枠を電力計リレー（`nature-power-relay`）と共有するため |

1日の区切りは UTC の0時（日本時間の9時）です。0以上の整数でなければ既定の値になります。

Workers の無料枠（1日10万要求）もアカウント全体で共有します。**断った要求も Worker の1要求に数えられる**ので、大量のアクセスは Worker では防げません。WAF で Worker の手前で止めてください。

## 開発

```bash
npm install
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run dev
```

ローカルの `cf.image` は簡易版で、対応していない指定は無視されます。品質、アニメーション、エラーの返り方などは本番でしか確かめられません。

## デプロイ

```bash
npm run deploy
```

カスタムドメイン `resize.pito.run` の Worker を置き換えます。初回は Durable Object のクラスを作るため、`wrangler versions upload` での段階的な公開はできません。

### 切り戻し

初回のデプロイより前のバージョンには、`wrangler rollback` で戻せません（Durable Object のクラスを作った変更はまたげないため）。それ以降のバージョンには戻せます。

```bash
npx wrangler rollback
```

サービスを止めるだけなら、受け付ける数を0にします。正しい要求にはすべて 503 を返します。次の `npm run deploy` で元に戻ります。

```bash
npx wrangler deploy --var DAILY_REQUEST_LIMIT:0
```
