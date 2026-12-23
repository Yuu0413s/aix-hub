# 1on2-reserve

## 概要

ゼミの1on1予約システム。スプレッドシートの日付タブ運用を置き換え、カレンダーから日付を選んで枠を予約する。
設計は `docs/design/reservation-system.md` を参照。

## 技術スタック

- ランタイム / パッケージ管理: Bun
- フロント: Vite + React + React Router + TanStack Query + Tailwind CSS
- API: Hono（フロントと同一の Cloudflare Worker で配信。`/api/*` のみ Worker、それ以外は SPA）
- DB: Neon PostgreSQL + Drizzle ORM
- 認証: better-auth（Google OAuth、大学ドメイン制限）
- デプロイ: Cloudflare Workers（`@cloudflare/vite-plugin`）
- テスト: bun test（`tests/` 配下）。DB を使うテストはテスト用の Neon ブランチに繋ぐ
- Lint / Format: Biome

## ディレクトリ構成

```
1on2-reserve/
├── src/
│   ├── worker/          Hono（API）。env.ts に Bindings 型
│   │   └── db/          Drizzle スキーマ・接続
│   ├── client/          React（SPA）
│   │   ├── routes/
│   │   ├── components/  画面の部品（ヘッダー・カレンダー・全体連絡など）
│   │   └── lib/
│   │       ├── api.ts          Hono RPC クライアント
│   │       ├── action-error.ts 予約・取消・ゲストの予約の失敗の文言（日別の表とマイページで共有）
│   │       ├── admin-tabs.ts   管理画面のタブの一覧（管理画面と admin のマイページで共有）
│   │       ├── announcement-error.ts 全体連絡の作成・編集・削除の失敗の文言
│   │       ├── auth-client.ts  better-auth クライアント・ログイン確認の loader・自分の情報（useMe）
│   │       ├── conference-error.ts 学会の登録・編集・削除とシリーズの作成の失敗の文言と、学会がすでに削除されていたかの判定（詳細の削除と編集のフォームで共有）
│   │       ├── conference-query.ts 学会の詳細の取得と、取得の失敗の文言と、学会が消えたときの一覧・詳細の古い印付け（詳細と編集で共有）
│   │       ├── conference-series-query.ts シリーズの一覧の取得（シリーズのプルダウンが使い、学会のフォームは同じキーで取り直す）
│   │       ├── day-event-error.ts 予定の作成・編集・削除の失敗の文言と、枠を閉じるときに取り消す予約の一覧の読み取り
│   │       ├── day-query.ts    その日の枠の取得（日別の表と枠の編集で共有）
│   │       ├── format-date.ts  日付・年付きの日付・月・期間・日時の表示（3月5日（金）・2027年3月5日（金）・2032年3月・2027年3月5日（金）〜2027年3月7日（日）・2026年11月10日 14:30）
│   │       ├── month-days-query.ts 月の開催日の取得（カレンダーと、連絡の日付のカレンダーの休講の印で共有）
│   │       ├── participation-error.ts 学会への参加の表明・状態の変更・取消の失敗の文言（状態のボタンと取消の確認ダイアログで共有）
│   │       ├── today.ts        今日の日付（日本時間。画面を開いたまま日付が変わったら描き直す。カレンダーが使う）
│   │       └── week-start.ts   週の始まりの選択（その端末のブラウザに保存）
│   └── shared/          フロント・API 共通（auth.ts に許可ドメインと役割の対応・ログインのエラーコード）
├── tests/               src/ と同じ階層構造
├── drizzle/             マイグレーション（生成物）
└── docs/
    ├── design/          設計メモ
    └── conventions/     プロジェクト固有の規約
```

## コマンド

| コマンド | 用途 |
|---|---|
| `bun run dev` | 開発サーバー起動（API と SPA を同時に配信） |
| `bun run test` | テスト実行（`.dev.vars.test` の `TEST_DATABASE_URL` と `TEST_ISOLATED_DATABASE_URL` を読む） |
| `bun run typecheck` | 型チェック（`tsc -b`） |
| `bun run lint` / `bun run lint:fix` | Biome による Lint・整形チェック / 自動修正 |
| `bun run build` | 本番ビルド |
| `bun run deploy` | ビルドして Workers にデプロイ（ふだんは Release の公開で `deploy.yml` が動かす） |
| `bun run cf-typegen` | `wrangler.jsonc` 変更後に Workers の型を再生成（`.dev.vars` は読まない。読むと `.dev.vars` の無い CI の検査と結果が変わるため） |
| `bun run db:generate` / `db:migrate` | マイグレーション生成 / 適用（`.dev.vars` を読む） |

## このプロジェクト固有のルール

- 規約は `docs/conventions/` を最優先で参照する
- 秘密情報は `.dev.vars` に置く（`.env` は使わない）。`.dev.vars.example` のみ git 管理する
- Worker の環境変数の型は `src/worker/env.ts` の `Bindings` に追加する。
  クライアントが `AppType` 経由で Worker のコードを型参照するため、グローバルな `Env`（`worker-configuration.d.ts`）には依存させない
- 秘密の値のキーを増やすときは、`wrangler.jsonc` の `secrets.required` にも足して `bun run cf-typegen` を実行する（無いキーは `.dev.vars` に書いてもローカルで読み込まれず、本番の登録漏れも検出できない）
- tsconfig はブラウザ用（app）/ Worker 用（worker）/ 設定ファイル用（node）/ テスト用（test）に分かれている。DOM と Workers のグローバル型が衝突するため
- wrangler コマンドを非対話で実行するときは `WRANGLER_SEND_METRICS=false` を付ける（メトリクス確認プロンプトで止まることがある）
