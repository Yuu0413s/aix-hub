// Worker の環境変数・binding の型。クライアントが AppType 経由でこのファイルを参照するため、
// wrangler types が生成するグローバルな Env には依存させない
export type Bindings = {
	DATABASE_URL: string;
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_URL: string;
	// 学年暦の読み取り（Gemini）の API キー。本番では必須（wrangler.jsonc の secrets.required）。
	// ローカルでは無くても動かせるよう任意にし、無ければ読み込みの API だけが 503 を返す
	GEMINI_API_KEY?: string;
	// 学年暦を読ませる Gemini のモデル名（wrangler.jsonc の vars）。廃止や無料枠の変更に、コードを変えずに追従するため
	GEMINI_MODEL: string;
};
