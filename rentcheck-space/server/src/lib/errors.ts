// 統一的應用程式錯誤：code 給程式判斷，message 給使用者看（繁體中文）
export class AppError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
  }
}
