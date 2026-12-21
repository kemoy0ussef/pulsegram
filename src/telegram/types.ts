export type TelegramParseMode = "HTML" | "MarkdownV2" | "Markdown";

export interface TelegramUser {
  readonly id: number;
  readonly is_bot: boolean;
  readonly first_name: string;
  readonly last_name?: string | undefined;
  readonly username?: string | undefined;
}

export interface TelegramChat {
  readonly id: number;
  readonly type: "private" | "group" | "supergroup" | "channel";
  readonly username?: string | undefined;
  readonly first_name?: string | undefined;
  readonly last_name?: string | undefined;
  readonly title?: string | undefined;
}

export interface TelegramPhotoSize {
  readonly file_id: string;
  readonly file_unique_id: string;
  readonly width: number;
  readonly height: number;
  readonly file_size?: number | undefined;
}

export interface TelegramDocument {
  readonly file_id: string;
  readonly file_unique_id: string;
  readonly file_name?: string | undefined;
  readonly mime_type?: string | undefined;
  readonly file_size?: number | undefined;
}

export interface TelegramMediaFile {
  readonly file_id: string;
  readonly file_unique_id: string;
  readonly file_name?: string | undefined;
  readonly mime_type?: string | undefined;
  readonly file_size?: number | undefined;
  readonly duration?: number | undefined;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly date: number;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser | undefined;
  readonly text?: string | undefined;
  readonly caption?: string | undefined;
  readonly reply_to_message?: TelegramMessage | undefined;
  readonly photo?: readonly TelegramPhotoSize[] | undefined;
  readonly document?: TelegramDocument | undefined;
  readonly audio?: TelegramMediaFile | undefined;
  readonly voice?: TelegramMediaFile | undefined;
  readonly video?: TelegramMediaFile | undefined;
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly message?: TelegramMessage | undefined;
  readonly data?: string | undefined;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage | undefined;
  readonly edited_message?: TelegramMessage | undefined;
  readonly callback_query?: TelegramCallbackQuery | undefined;
}

export interface TelegramFile {
  readonly file_id: string;
  readonly file_unique_id: string;
  readonly file_size?: number | undefined;
  readonly file_path?: string | undefined;
}

export interface InlineKeyboardButton {
  readonly text: string;
  readonly callback_data?: string | undefined;
  readonly url?: string | undefined;
}

export interface InlineKeyboardMarkup {
  readonly inline_keyboard: readonly (readonly InlineKeyboardButton[])[];
}

export interface KeyboardButton {
  readonly text: string;
}

export interface ReplyKeyboardMarkup {
  readonly keyboard: readonly (readonly KeyboardButton[])[];
  readonly is_persistent?: boolean | undefined;
  readonly resize_keyboard?: boolean | undefined;
  readonly one_time_keyboard?: boolean | undefined;
  readonly input_field_placeholder?: string | undefined;
}

export interface ReplyKeyboardRemove {
  readonly remove_keyboard: true;
  readonly selective?: boolean | undefined;
}

export type TelegramReplyMarkup =
  | InlineKeyboardMarkup
  | ReplyKeyboardMarkup
  | ReplyKeyboardRemove;

export interface TelegramBotCommand {
  readonly command: string;
  readonly description: string;
}

export type TelegramBotCommandScope =
  | { readonly type: "default" }
  | { readonly type: "all_private_chats" }
  | { readonly type: "chat"; readonly chat_id: number };

export type TelegramMenuButton =
  | { readonly type: "commands" }
  | { readonly type: "default" };

export interface TelegramResponseParameters {
  readonly retry_after?: number | undefined;
  readonly migrate_to_chat_id?: number | undefined;
}

export interface TelegramApiSuccess<T> {
  readonly ok: true;
  readonly result: T;
}

export interface TelegramApiFailure {
  readonly ok: false;
  readonly error_code: number;
  readonly description: string;
  readonly parameters?: TelegramResponseParameters | undefined;
}

export type TelegramApiResponse<T> = TelegramApiSuccess<T> | TelegramApiFailure;
