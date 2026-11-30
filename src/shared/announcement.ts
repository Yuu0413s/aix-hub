import {
	addDays,
	addMonths,
	DATE_MAX,
	FRIDAY,
	isFriday,
	utcMidnight,
} from "./date";
import { countCharacters } from "./profile";

// 画面でも使う値。zod を使う schemas.ts に置くと、画面のコードに zod まで取り込まれるため分けている（profile.ts と同じ理由）
export const ANNOUNCEMENT_BODY_MAX_LENGTH = 1000;

// 開始日が空のとき、連絡の日付の何日前から表示するか（前の週の金曜）。
// 何か月も先の連絡を書いたときに、その間ずっとトップに出続けないようにするため（2026-11-30, Issue #53 で決定）。
// API の SQL（services/announcement.ts）と、画面の送る前の確かめ（下の announcementInputProblem）・表示期間の表示で同じ値を使う
export const ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS = 7;

// 開始日が空のとき、表示を始めるいちばん早い日（連絡の日付の7日前）。
// 実際に表示を始めるのは、この日と作成日の遅いほう
export function earliestDefaultDisplayStart(date: string): string {
	return addDays(date, -ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS);
}

// サーバーと同じく、前後の空白を除いてから数える
export function announcementBodyLength(value: string) {
	return countCharacters(value.trim());
}

// 入力欄で、送る前に止める理由。無ければ null。サーバーでも確かめるが、送る前に分かるものはここで知らせる。
// 表示期間の確かめは API の表示の決まり（services/announcement.ts）と合わせる必要があり、API では確かめない条件も含むため、
// 画面の部品から切り出してここに置き、テストする（tests/shared/announcement.test.ts）
export function announcementInputProblem({
	date,
	body,
	displayFrom,
	displayUntil,
	today,
}: {
	date: string;
	body: string;
	displayFrom: string;
	displayUntil: string;
	today: string;
}) {
	if (date === "") {
		return "日付を選んでください";
	}
	if (body.trim() === "") {
		return "本文を入力してください";
	}
	if (announcementBodyLength(body) > ANNOUNCEMENT_BODY_MAX_LENGTH) {
		return `本文は${ANNOUNCEMENT_BODY_MAX_LENGTH}文字以内で入力してください`;
	}
	// API は両方入っているときしか前後を確かめないため、空を補ったあとの期間でも確かめる。
	// これから表示される日が無い連絡は、表示中にも表示前にも出ず、書いた人も見つけられなくなるため、送らせない。
	// 文言は、直す場所が利用者に分かるよう、止めた理由ごとに分ける
	const end = displayUntil === "" ? date : displayUntil;
	// 開始日が終了日より後（終了日が空なら、連絡の日付より後）。終了日を今日以降にしても直らないため、開始日の直し方を伝える
	if (displayFrom !== "" && displayFrom > end) {
		return "表示開始日は、表示終了日（空なら連絡の日付）と同じ日かそれより前にしてください";
	}
	// 開始日が空なら、API は「作成日」と「連絡の日付の7日前」の遅いほうから表示する（services/announcement.ts）。
	// 終了日が7日前より前だと、作成日がいつでも表示される日が無い
	if (displayFrom === "" && end < earliestDefaultDisplayStart(date)) {
		return "表示終了日を連絡の日付の7日前以降にするか、表示開始日を入れてください";
	}
	// ここまで来れば、表示を始める日は end 以前（開始日は end 以前。空なら作成日か7日前で、7日前は end 以前）。
	// 作成日は、新しく書くなら今日、編集なら今日以前のため、
	// これから表示される日があるかは、表示される最後の日（end）が今日より前かだけで決まる
	if (end < today) {
		return "この期間では、これから表示される日がありません。表示終了日（空なら連絡の日付）を今日以降にしてください";
	}
	return null;
}

// 以下は、日付を選ぶカレンダー（client/components/announcement-date-picker.tsx）と入力欄が使う決まり。
// 画面の部品にはテストが無いため、月の計算と日付の決め方をここに置き、テストする（tests/shared/announcement.test.ts）

// 今月を含めて何か月分を選べるようにするか（11月なら翌年の11月まで）。
// 開催日の行は Cron が4週分しか作らないが、連絡は開催日の行が無い先の金曜にも書ける（2026-11-30, Issue #53 で決定）
export const ANNOUNCEMENT_SELECTABLE_MONTH_COUNT = 13;

// カレンダーで押せる日か。今日（日本時間）以降の金曜で、API が受け付ける日付（2099-12-31 まで）
export function isSelectableAnnouncementDate(date: string, today: string) {
	return isFriday(date) && date >= today && date <= DATE_MAX;
}

// カレンダーで移れる月の範囲（YYYY-MM、両端を含む）。押せる日が1日も無いなら null
// - 最初の月は、今日以降で一番近い金曜（今日が金曜なら今日）の月。月末の金曜を過ぎると今月には押せる日が無いため、
//   今月から始めると、開いたときに押せる日の無い月が出てしまう
// - 最後の月は、今月から数えて13か月目。API は 2099年12月より先を受け付けないため、そこで止める
export function announcementSelectableMonths(
	today: string,
): { first: string; last: string } | null {
	const daysUntilFriday = (FRIDAY - utcMidnight(today).getUTCDay() + 7) % 7;
	const nextFriday = addDays(today, daysUntilFriday);
	if (nextFriday > DATE_MAX) {
		return null;
	}
	const last = addMonths(
		today.slice(0, 7),
		ANNOUNCEMENT_SELECTABLE_MONTH_COUNT - 1,
	);
	return {
		first: nextFriday.slice(0, 7),
		last: last > DATE_MAX.slice(0, 7) ? DATE_MAX.slice(0, 7) : last,
	};
}

// カレンダーに出す月。選んでいる日が範囲の月ならその月、範囲の外（編集中の過去の日など）や未選択なら最初の月
export function announcementInitialMonth(
	value: string,
	months: { first: string; last: string },
) {
	const month = value.slice(0, 7);
	return value !== "" && month >= months.first && month <= months.last
		? month
		: months.first;
}

// 表示中の月を範囲に収める。カレンダーを開いたまま日をまたぐと範囲が変わり、
// 押せる日の無くなった月（範囲より前の月）が出たままにならないようにする
export function clampAnnouncementMonth(
	month: string,
	months: { first: string; last: string },
) {
	if (month < months.first) {
		return months.first;
	}
	if (month > months.last) {
		return months.last;
	}
	return month;
}

// 入力欄で送る日付。未選択なら ""
// - 編集中の連絡の元の日付は、過去や選べる範囲の外でも、選び直さずにそのまま保存できる
// - それ以外で押せない日（入力中に日をまたいで過ぎた日など）は、選んでいないことにして選び直してもらう
export function announcementFormDate({
	selectedDate,
	originalDate,
	today,
}: {
	selectedDate: string;
	// 編集中の連絡の元の日付。新しく書くときは null
	originalDate: string | null;
	today: string;
}) {
	if (selectedDate === "" || selectedDate === originalDate) {
		return selectedDate;
	}
	return isSelectableAnnouncementDate(selectedDate, today) ? selectedDate : "";
}
