# scarlint

[![CI](https://github.com/hoaga30/scarlint/actions/workflows/ci.yml/badge.svg)](https://github.com/hoaga30/scarlint/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

scarlint giúp bạn phát hiện lỗi lặp lại trong mã do Claude Code, Codex và các trợ lý AI khác viết trước khi commit.

Mỗi lỗi bạn sửa có thể trở thành một quy tắc kiểm tra.

[English](README.md)

## Một ví dụ

Bạn đã ghi trong `CLAUDE.md`.

```markdown
Dùng logger của dự án thay cho `console.log`.
```

Trợ lý vẫn thêm `console.log(result)` ở dòng 12 của `src/report.ts`. Bạn đổi thành `logger.info(result)` rồi chạy `npx scarlint learn`. scarlint có thể tạo một quy tắc như sau.

```yaml
id: no-console-log
language: TypeScript
severity: error
message: Dùng logger của dự án.
rule:
  pattern: console.log($$$ARGS)
```

Sau khi bạn lưu quy tắc, `npx scarlint check` sẽ báo nếu gặp lại `console.log` trong mã TypeScript.

```text
src/report.ts:12:3  error  no-console-log
Dùng logger của dự án.
```

## Thử trong năm phút

Bạn cần Node.js 20 trở lên và một kho Git riêng để thử. Dùng thư mục hook mặc định của Git và cấu hình tên, email để commit. Các lệnh chạy được trong PowerShell, cmd, bash và zsh. Nếu chưa có kho để thử, chạy `git init scarlint-demo` rồi `cd scarlint-demo`.

Trong kho thử, chạy `npm init -y` nếu chưa có `package.json`. Dùng trình soạn thảo để tạo và lưu `.gitignore` với dòng sau. Git sẽ bỏ qua thư mục chứa các gói đã cài.

```text
node_modules/
```

Dùng quy tắc có sẵn không mất phí và không cần gọi AI. Khi chạy `learn` hoặc `import`, scarlint dùng công cụ AI dòng lệnh bạn đã cài.

1. **Cài đặt.**

   ```sh
   npm install -D scarlint
   ```

   npm có thể cảnh báo rằng tập lệnh cài đặt của `@ast-grep/cli` là "not yet covered by allowScripts". Bạn không cần phê duyệt gì. scarlint vẫn hoạt động bình thường khi tập lệnh này không chạy.

2. **Bật kiểm tra.** Chạy `npx scarlint init`. Trong kho mã mới dùng thư mục hook mặc định, bạn sẽ thấy:

   ```text
   sgconfig.yml
   .scarlint/.gitignore
   Commit these files so that everyone who clones the repo gets the rules.
   Installed on this machine only: .git/hooks/pre-commit
   ```

   Git sẽ chạy scarlint trước mỗi commit trên máy này.

3. **Thêm quy tắc có sẵn.** `add --all` dựa vào ngôn ngữ của các tệp đã có trong dự án. Nếu dự án còn trống, hãy tạo và lưu tệp `scarlint-demo.ts` để làm theo ví dụ này.

   ```ts
   const ready = true;
   ```

   Chạy lệnh sau để thêm quy tắc cho các ngôn ngữ tìm được.

   ```sh
   npx scarlint add --all
   ```

   Với ví dụ TypeScript, tìm dòng `added no-ts-suppress` trong danh sách. Dòng `Rules saved in .scarlint/rules.` cho biết các quy tắc đã được lưu. Nếu dự án dùng ngôn ngữ khác, hãy chạy `npx scarlint list` để chọn một quy tắc đã cài rồi thử thêm một dòng vi phạm quy tắc đó vào tệp đã có.

4. **Thêm một dòng để thử.** Đặt dòng chú thích dưới đây ngay trên một dòng trong tệp mẫu hoặc một tệp TypeScript đã có, rồi lưu tệp.

   ```ts
   // @ts-ignore
   const ready = true;
   ```

5. **Thử commit.** Chạy `git add .` để đưa cả phần thiết lập vào commit. Như vậy, các quy tắc sẽ đi cùng mã.

   ```sh
   git add .
   git commit -m "Try scarlint"
   ```

   Hook báo lỗi bên dưới và Git chặn commit.

   ```text
   scarlint-demo.ts:1:1  error  no-ts-suppress
   Remove @ts-ignore and @ts-nocheck. Use @ts-expect-error with a short reason.
   scarlint blocked this commit: 1 error on staged lines.
   Fix the lines, git add the files again, then commit.
   ```

   Dòng đầu ghi tên tệp, số dòng, số cột, mức độ và mã quy tắc. Dòng tiếp theo cho biết cần sửa gì.

6. **Sửa và commit lại.** Xóa dòng chú thích trong trình soạn thảo rồi lưu tệp. Chạy lại `git add` để Git lấy bản đã sửa. Nếu dùng tệp đã có, hãy thay đường dẫn trong lệnh bằng đường dẫn của tệp bạn vừa sửa.

   ```sh
   git add scarlint-demo.ts
   git commit -m "Try scarlint"
   ```

   Khi kiểm tra commit thành công, scarlint không in gì. Git lưu cả tệp mẫu đã sửa lẫn phần thiết lập scarlint vào commit.

## Cách dùng hằng ngày

Khi trợ lý mắc lỗi trong một tệp đã có, hãy sửa lỗi rồi chạy `npx scarlint learn`. Bạn có thể để bản sửa trong thư mục làm việc hoặc commit trước khi chạy lệnh. Xem quy tắc đề xuất và những đoạn mã bị báo. Nhấn `y` để lưu, `n` để bỏ qua hoặc `e` để sửa quy tắc rồi kiểm tra lại. Quy tắc đã lưu có hiệu lực ngay trên máy này, kể cả trước khi commit, và commit quy tắc cùng các bài kiểm thử sẽ chia sẻ quy tắc với cả nhóm. Nếu lỗi lặp lại trên dòng đã stage, hook sẽ chặn commit khi quy tắc báo lỗi.

## Dùng với Claude Code và Codex

Chạy `npx scarlint init --agent claude,codex` để bật hook cho cả hai. Nếu chỉ dùng một trợ lý, truyền `claude` hoặc `codex`. Claude Code nhận báo cáo sau mỗi lần dùng `Edit`, `Write` hoặc `MultiEdit`. Codex nhận báo cáo sau `apply_patch`. Vào cuối lượt, hook Stop kiểm tra các dòng được thêm, kể cả khi sửa qua shell, và có thể yêu cầu trợ lý tiếp tục một lần để xử lý các vấn đề phát hiện được.

Nếu đã thiết lập hook cho trợ lý, chạy lại lệnh `init` trên để thêm Stop. Trong Codex, mở kho mã rồi dùng `/hooks` để tin cậy các hook sau khi thiết lập hoặc tin cậy lại sau khi cập nhật. Commit các tệp cấu hình vừa tạo để cả nhóm dùng chung. Xem [cách hoạt động và giới hạn của hook dành cho trợ lý](https://github.com/hoaga30/scarlint/blob/main/docs/reference.md#agent-hooks).

## Nhập hướng dẫn có sẵn

Chạy `npx scarlint import` để tìm các tệp hướng dẫn như `CLAUDE.md` và `AGENTS.md`. Nếu chỉ muốn đọc một tệp, chạy `npx scarlint import AGENTS.md`. Lệnh cho biết mục nào có thể viết thành quy tắc, mục nào đã có quy tắc và mục nào nằm ngoài khả năng kiểm tra. Hãy xem lại các quy tắc được đề xuất.

Lệnh giải thích các quy ước không thể kiểm tra và đếm các dòng hướng dẫn còn lại mà AI không tìm thấy quy ước viết mã. Dùng `--verbose` để liệt kê tất cả. Nếu AI trả về đủ 40 mục, hãy nhập một tệp nhỏ hơn hoặc chạy lại sau khi lưu quy tắc.

## Giữ bộ quy tắc gọn

- Chạy `npx scarlint list` để xem mỗi quy tắc đã báo bao nhiêu lần trên máy này. scarlint đếm từng lần báo khi kiểm tra các dòng đã stage hoặc khi hook kiểm tra phần mã trợ lý vừa sửa.
- Chạy `npx scarlint remove <id>` để xóa quy tắc đã lưu, các biến thể theo ngôn ngữ và các bài kiểm thử đi kèm. Commit thay đổi để cả nhóm cùng dùng.
- Chạy `npx scarlint prune` để xem trước các quy tắc đủ điều kiện xóa. Chạy `npx scarlint prune --apply` để xem và xóa.
- Chạy `npx scarlint pending` để xem các đề xuất đang chờ, `npx scarlint review` để duyệt, hoặc `npx scarlint discard <id>` để bỏ một đề xuất.
- `learn` từ chối đề xuất nếu quy tắc báo hơn 10 chỗ ngoài phần bạn vừa sửa. `add --all` bỏ qua quy tắc có sẵn nếu quy tắc đó báo hơn 10 chỗ. Nếu quy tắc báo cả đoạn mã hợp lệ, hãy thu hẹp phạm vi trước khi lưu.
- Để một quy tắc bỏ qua một tệp, thêm đường dẫn của tệp vào `ignores` trong YAML của quy tắc đó. Dùng `files` để giới hạn quy tắc theo đường dẫn hoặc mẫu glob. Để bỏ qua một dòng, đặt `// ast-grep-ignore: rule-id -- reason` ngay phía trên, ghi đúng mã quy tắc và lý do ngoại lệ.

## Giới hạn

- Quy tắc kiểm tra cú pháp trong từng tệp. Phần logic đi qua nhiều tệp và logic nghiệp vụ nằm ngoài phạm vi kiểm tra. Nếu lỗi nằm ngoài khả năng của quy tắc, `learn` nêu lý do và trả về mã `4`.
- scarlint chỉ hỗ trợ TypeScript (gồm TSX), JavaScript (gồm JSX) và Python.
- Người có quyền commit cũng có thể sửa quy tắc hoặc bỏ qua hook của Git. Trong CI, [`--protect-rules` chuyển cảnh báo về thay đổi quy tắc thành lỗi](https://github.com/hoaga30/scarlint/blob/main/docs/reference.md#changes-to-rules). Dùng bảo vệ nhánh để yêu cầu duyệt thay đổi.

## Vấn đề thường gặp

| Vấn đề | Cách sửa |
| --- | --- |
| PowerShell báo không cho chạy tập lệnh khi dùng `npx` | Dùng `npx.cmd` thay cho `npx`, hoặc chạy lệnh trong Command Prompt (`cmd`). |
| `npx` không tìm thấy scarlint | Chạy `npm install -D scarlint` trong dự án, hoặc chạy `npm ci` nếu dự án đã khai báo gói và có tệp khóa phiên bản. Chạy lệnh từ thư mục gốc của kho mã. |
| Thiếu hook sau khi tải kho mã về | Chạy `npm ci`, rồi `npx scarlint init` trong bản sao của bạn. Chạy `npx scarlint doctor` để kiểm tra cài đặt. |
| Git dùng thư mục hook chung hoặc đã có hook | `init` in đường dẫn hoặc báo cần thêm lệnh vào hook hiện có. Thêm `npx --no-install scarlint check --staged` vào hook chạy trước commit để Git dừng khi có lỗi. Nếu dùng chung hook, chỉ chạy dòng đó trong các kho có scarlint. |
| Codex chưa tin cậy hook | Mở Codex trong kho mã, chạy `/hooks` và chọn tin cậy hook scarlint. |
| Một quy tắc báo quá nhiều | Bỏ đề xuất hoặc sửa ngay lúc duyệt. Với quy tắc đã cài, thu hẹp mẫu hoặc phạm vi tệp trong `.scarlint/rules/`, rồi chạy `npx scarlint test` và `npx scarlint check`. |

## Tra cứu

[Lệnh, mã thoát, cách kiểm chứng và thay đổi quy tắc](https://github.com/hoaga30/scarlint/blob/main/docs/reference.md) · [Giấy phép MIT](LICENSE)
