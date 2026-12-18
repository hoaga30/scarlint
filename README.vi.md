# scarlint

Biến lỗi do trợ lý AI viết mã gây ra thành quy tắc ast-grep đã được kiểm chứng trên dự án để trợ lý tránh lặp lại lỗi.

Claude Code, Codex và các trợ lý khác có thể bỏ qua điều bạn ghi trong `CLAUDE.md` hay `AGENTS.md`. scarlint đọc bản sửa của bạn, nhờ AI đề xuất một quy tắc [ast-grep](https://ast-grep.github.io/), rồi thử quy tắc đó trên mã của bạn trước khi lưu. Hỗ trợ TypeScript, JavaScript và Python. Miễn phí, giấy phép MIT, không thu thập dữ liệu.

[English](README.md)

## Trước và sau

Bạn đã ghi trong `CLAUDE.md` rằng hãy dùng bộ ghi nhật ký của dự án thay cho `console.log`. Trợ lý AI vẫn thêm `console.log(result)`. Sau khi bạn sửa, scarlint có thể biến lỗi này thành quy tắc chặn commit nếu mẫu đó xuất hiện trên những dòng đã được đưa vào danh sách chuẩn bị commit.

```yaml
id: no-console-log
language: TypeScript
severity: error
message: Use the project logger.
rule:
  pattern: console.log($$$ARGS)
```

`scarlint check` in đường dẫn, số dòng, số cột, mức độ và mã quy tắc. Thông báo nằm ở dòng tiếp theo.

```text
src/report.ts:12:3  error  no-console-log
Use the project logger.
```

## Bắt đầu nhanh

Bạn cần Node.js 20 trở lên, một dự án dùng Git và công cụ AI chạy được trên dòng lệnh để dùng `learn`. scarlint học quy tắc kiểm tra từng tệp TypeScript (gồm TSX), JavaScript (gồm JSX) và Python.

1. Cài scarlint bằng `npm install -D scarlint`.
2. Chạy `npx scarlint init` để chỉ cài Git hook, hoặc thêm `--agent claude,codex` để cài hook Claude Code và Codex (dùng `/hooks` để tin cậy hook Codex).
3. Sửa một lỗi do trợ lý AI gây ra. Để phần sửa trong thư mục làm việc hoặc lưu vào commit mới nhất.
4. Chạy `npx scarlint learn`. Xem quy tắc và các chỗ đã khớp trong dự án. Nhấn `y` để lưu, `n` để bỏ qua, hoặc `e` để sửa quy tắc rồi kiểm tra lại.

5. Lưu `package.json`, tệp khóa phiên bản, `sgconfig.yml`, `.scarlint/` và các cài đặt trợ lý AI hoặc workflow đã tạo vào Git.

Với Gemini CLI, chạy `npx scarlint init --agent gemini` để cài hook trong `.gemini/settings.json`. Hook này làm theo tài liệu của Gemini CLI và chưa được thử với Gemini CLI thật.

scarlint lưu quy tắc trong `.scarlint/rules/`, bài kiểm tra trong `.scarlint/tests/` và quyết định loại đề xuất từ `import` trong `.scarlint/discarded.json` nếu có. Tệp `.scarlint/.gitignore` loại hàng đợi (`pending/`) và số lần phát hiện (`state.json`) trên máy này khỏi Git.

Lệnh kiểm tra trước commit nằm trong `.git/hooks`, nên mỗi người chạy `npx scarlint init` một lần sau khi tải dự án về. Lệnh này dùng gói đã cài, vì vậy cần chạy `npm ci` trước. npm có thể cảnh báo rằng tập lệnh cài đặt của `@ast-grep/cli` chưa chạy; scarlint vẫn hoạt động bình thường.

Để thử phiên bản chưa phát hành, trong bản sao mã nguồn scarlint hãy chạy `npm ci`, `npm run build` và `npm pack`. Trong dự án của bạn, cài gói vừa tạo bằng `npm install -D "/đường/dẫn/đến/scarlint-<version>.tgz"` rồi làm tiếp từ bước 2.

Theo mặc định, `learn` lấy phần thay đổi trong thư mục làm việc so với `HEAD` nếu có thay đổi. Nếu thư mục làm việc sạch, lệnh dùng commit `HEAD`. Lệnh in ra nguồn đã chọn và bỏ qua tệp mới chưa có phiên bản trước đó. Dùng `--no-diff` kèm mô tả nếu muốn kiểm chứng quy tắc chỉ bằng ví dụ.

Chạy `npx scarlint doctor` để kiểm tra dự án đã được bảo vệ.

## Quy tắc có sẵn

scarlint có sẵn quy tắc cho TypeScript, JavaScript và Python. `npx scarlint add` in mã, nhóm và thông báo của từng quy tắc. `npx scarlint add <id>` kiểm chứng và lưu quy tắc bất kể số chỗ đã khớp. `npx scarlint add --all` chọn quy tắc theo ngôn ngữ trong các tệp Git đang theo dõi và các tệp chưa được theo dõi mà Git không bỏ qua. Lệnh bỏ qua quy tắc có hơn 10 chỗ đã khớp. Thông báo bỏ qua ghi lệnh để vẫn cài quy tắc đó. Lệnh này không gọi công cụ AI và bỏ qua quy tắc đã cài. Lệnh kiểm chứng song song tối đa bốn quy tắc rồi lưu theo thứ tự trong danh mục. Lệnh in một dòng cho mỗi quy tắc đã cài, kèm số chỗ đã khớp nếu lớn hơn 0, và kết thúc bằng dòng ghi thư mục `.scarlint/rules`. Kiểm tra phần chuẩn bị commit và các hook bỏ qua chỗ đã khớp trên những dòng Git đang theo dõi mà không có thay đổi. Kiểm tra toàn bộ có thể thất bại vì các chỗ đã khớp. Workflow CI được tạo dùng `check --since` để kiểm tra các dòng thêm từ commit chung với phiên bản gốc, và kiểm tra toàn bộ khi tạo nhánh mới.

## Cách scarlint kiểm chứng quy tắc

- Kiểm tra cấu trúc YAML, các trường của quy tắc và ngôn ngữ. Loại đề xuất nếu quy tắc có lệnh tự sửa mã, hoặc nếu quy tắc hay ví dụ chứa dữ liệu có dạng thông tin bí mật đã biết.
- Dùng ít nhất hai ví dụ khác nhau mà quy tắc phải phát hiện và hai ví dụ khác nhau mà quy tắc phải bỏ qua. Khi có phần thay đổi, scarlint chuẩn hóa khoảng trắng rồi kiểm tra xem có ít nhất một ví dụ thuộc nhóm cần phát hiện khác với mọi đoạn mã đã xóa hay không. Các ví dụ phải vượt qua bài kiểm tra của ast-grep.
- Thử tạo biến thể cho những dạng JavaScript hoặc TypeScript khác có trong các tệp được Git theo dõi. Chỉ giữ biến thể đọc được và vượt qua bài kiểm tra ví dụ. Quy tắc chính phải vượt qua kiểm tra.
- Khi có phần thay đổi, quy tắc phải khớp ở vùng thay đổi trong mã cũ và không được khớp ở vùng thay đổi trong mã mới. Nếu chỉ chèn thêm mã, scarlint kiểm tra các dòng quanh chỗ chèn trong tệp cũ và yêu cầu chỗ khớp phải biến mất trong tệp mới.
- Quét thư mục làm việc hiện tại. Nếu có hơn 10 chỗ khớp ngoài vùng thay đổi, scarlint loại quy tắc đề xuất. Các chỗ khớp còn lại được hiển thị để bạn xem.

AI có thể dựa vào kết quả kiểm tra để sửa đề xuất, với tổng cộng tối đa ba lần thử. Quy tắc chỉ được lưu khi đã qua kiểm tra và bạn đồng ý trên màn hình xem lại hoặc bằng lệnh.

## Các lệnh

| Lệnh | Công dụng |
| --- | --- |
| `init [--agent claude,codex,gemini] [--no-pre-commit] [--github-action]` | Thiết lập ast-grep và lệnh kiểm tra trước khi Git tạo commit. Chọn trợ lý để kiểm tra sau khi sửa tệp. Nếu đã có lệnh kiểm tra trước commit hoặc thư mục chứa lệnh được dùng chung, scarlint in ra dòng cần thêm. Có thể tạo quy trình GitHub Actions để chạy bài kiểm tra và quét mã. |
| `import [file...]` | Phân loại tệp hướng dẫn và tạo quy tắc đã kiểm chứng. Hỗ trợ `--agent`, `--timeout`, `--yes`, `--verbose` và `--again`. |
| `learn [description]` | Đề xuất và kiểm chứng quy tắc. Chọn một nguồn bằng `--commit <rev>`, `--staged`, `--worktree` hoặc `--no-diff` (cần mô tả). Dùng `--agent <name>` với `auto`, `claude`, `codex`, `grok` hoặc `custom`. Đặt thời gian chờ bằng `--timeout <seconds>` (mặc định 180 giây). Dùng `--yes` để lưu ngay, kèm `--allow-existing` nếu dự án đã có chỗ khớp. Khi chạy không có phiên dòng lệnh tương tác và không dùng `--yes`, scarlint lưu đề xuất để xem sau. |
| `add [id...] [--all]` | Liệt kê quy tắc có sẵn, hoặc kiểm chứng rồi lưu các quy tắc được chỉ định. `--all` thêm quy tắc có sẵn cho ngôn ngữ có trong các tệp Git đang theo dõi và các tệp chưa được theo dõi mà Git không bỏ qua. Mã không có trong danh sách là lỗi dùng lệnh. Quy tắc không vượt qua kiểm chứng được báo lỗi và lệnh tiếp tục với quy tắc khác. |
| `check [paths...] [--json]` hoặc `check --staged [--json] [--protect-rules]` hoặc `check --since <rev> [--json] [--protect-rules]` | Quét các đường dẫn đã chọn (mặc định là `.`). Với `--staged` hoặc `--since`, kiểm tra các dòng được thêm và báo thay đổi đối với quy tắc. `--protect-rules` chuyển cảnh báo về thay đổi quy tắc thành lỗi. `--json` in kết quả dưới dạng mảng JSON. |
| `test` | Chạy các bài kiểm tra quy tắc của ast-grep và bỏ qua bài kiểm tra so sánh với kết quả đã lưu. |
| `list` | Hiện mã quy tắc, ngôn ngữ, mức độ, ngày tạo, nguồn và số lần quy tắc được kích hoạt qua kiểm tra staged hoặc hook trên máy này (mỗi kết quả tính một lần, không phải số chỗ khớp trong mã). |
| `pending` | Liệt kê đề xuất đang chờ duyệt, sắp xếp theo mã. |
| `review [id...]` | Duyệt cả hàng đợi hoặc các đề xuất được chọn trong phiên dòng lệnh tương tác. |
| `accept [id...]` | Kiểm chứng lại rồi lưu một hoặc nhiều đề xuất, hoặc liệt kê mã nếu không truyền mã nào. Các chỗ đã khớp vẫn có thể giữ nguyên mà không chặn commit cho đến khi có người sửa những dòng đó. |
| `discard <id...>` | Loại một hoặc nhiều đề xuất khỏi hàng đợi và lưu quyết định đối với các câu hướng dẫn đã nhập. |
| `prune [--days <days>] [--apply] [--yes]` | Liệt kê các quy tắc scarlint có bài kiểm tra thất bại, có mẫu đường dẫn không khớp tệp nào Git theo dõi, hoặc đã quá hạn mà chưa phát hiện lần nào trên máy này (mặc định 90 ngày). `--apply` xóa quy tắc đủ điều kiện sau khi hỏi xác nhận. `--yes` bỏ qua bước hỏi và là tùy chọn bắt buộc khi xóa trong phiên không tương tác. |
| `hook claude`, `hook codex` hoặc `hook gemini` | Đọc thông tin về lần sửa tệp của trợ lý từ đầu vào chuẩn. Báo chỗ khớp trên các dòng đã đổi, hoặc ở bất kỳ đâu trong tệp mới chưa được Git theo dõi. Trợ lý nhận kết quả qua đầu ra lỗi chuẩn. |
| `doctor` | Kiểm tra Git, ast-grep, quy tắc, bài kiểm tra, hook và một ví dụ vi phạm. Hiện số đề xuất đang chờ duyệt. |
| `--help`, `<command> --help`, `--version` | Xem cách dùng, trợ giúp cho từng lệnh hoặc phiên bản. `-h` cũng mở trợ giúp. |

Một số cửa sổ lệnh thay đổi mã thoát: `powershell -Command` đổi mọi lỗi thành `1`.

| Mã thoát | Ý nghĩa |
| --- | --- |
| `0` | Lệnh đã hoàn tất. Với `check`, không có kết quả ở mức lỗi. Nếu chỉ có cảnh báo, mã thoát vẫn là `0`. |
| `1` | `check` phát hiện lỗi (kể cả lỗi liên quan đến thay đổi quy tắc khi dùng `--protect-rules`), bài kiểm tra quy tắc thất bại hoặc có lỗi khi chạy. Nếu lệnh kiểm tra của trợ lý gặp lỗi nội bộ hoặc lỗi đầu vào thì trợ lý vẫn có thể tiếp tục. |
| `2` | Dùng sai lệnh (kể cả dùng `--protect-rules` mà thiếu `--staged` hoặc `--since`) hoặc lệnh kiểm tra của trợ lý tìm thấy chỗ khớp. |
| `3` | Đã lưu đề xuất để xem lại sau. |
| `4` | Không thể diễn đạt lỗi bằng quy tắc. |
| `5` | `learn` không kiểm chứng được quy tắc sau ba lần thử, `accept` không kiểm chứng lại được một đề xuất, hoặc `add` không kiểm chứng được quy tắc có sẵn. |

| Lệnh | Mã thoát |
| --- | --- |
| `pending` | `0` nếu liệt kê thành công, kể cả khi hàng đợi trống. `1` nếu không đọc được một đề xuất. |
| `review` | `0` nếu không có lỗi khi duyệt, kể cả khi bỏ qua hoặc thoát. `1` nếu không đọc được một đề xuất hoặc duyệt thất bại. `2` nếu mã không hợp lệ hoặc không có phiên dòng lệnh tương tác. |
| `accept` | `0` nếu lưu hoặc liệt kê mã thành công. `1` nếu thiếu đề xuất, không đọc được đề xuất hoặc lưu thất bại. `2` nếu mã không hợp lệ. `5` nếu kiểm chứng lại thất bại. |
| `discard` | `0` nếu loại thành công. `1` nếu thiếu đề xuất, không đọc được đề xuất hoặc không thể ghi quyết định hay xóa đề xuất. `2` nếu mã không hợp lệ hoặc không truyền mã nào. |
| `import` | `0` nếu không đưa đề xuất mới vào hàng đợi và không có lỗi, kể cả khi chỉ in kế hoạch. `1` nếu có lỗi khi chạy trước bước tạo quy tắc. `2` nếu đầu vào không hợp lệ, kể cả khi không tìm thấy tệp hướng dẫn. `3` nếu có đề xuất được đưa vào hàng đợi và không có lỗi. `5` nếu có lỗi khi tạo quy tắc hoặc cả hai phản hồi phân loại đều không hợp lệ. |

## Thay đổi quy tắc

Từ phiên bản 0.5.0, `check --staged` so sánh `sgconfig.yml` và các tệp trong `ruleDirs` và `utilDirs` ở cả vùng chuẩn bị commit của Git và cây làm việc với `HEAD`. Phép so sánh này bỏ qua các tệp Git chưa theo dõi và đánh dấu những thay đổi chỉ có trong cây làm việc bằng `(not staged)`. `check --since <rev>` so sánh các đầu vào tương ứng ở `HEAD` với commit chung với `<rev>`.

Phép so sánh bỏ qua thư mục quy tắc hoặc thư mục quy tắc tiện ích đã cấu hình nếu thư mục đó là liên kết tượng trưng hoặc nằm bên dưới một liên kết tượng trưng trong bất kỳ trạng thái nào được so sánh. `--protect-rules` báo lỗi ngay cả khi không có thay đổi.

Cảnh báo `scarlint-rule-change` nêu các quy tắc bị xóa, bị hạ mức độ, bị thu hẹp phạm vi tệp hoặc đổi cách tìm chỗ khớp. Lệnh cũng báo khi cách hoạt động của quy tắc tiện ích thay đổi (`utility rules changed`) hoặc khi `languageGlobs`, `ruleDirs` hay `utilDirs` thay đổi (`scan settings changed`). Chỉ thêm thư mục quy tắc hoặc thư mục quy tắc tiện ích thì không có cảnh báo về thiết lập quét.

Khi một trong các đầu vào này thay đổi, lệnh dùng toàn bộ quy tắc cùng cấu hình tại mốc so sánh để quét các dòng được thêm trong thay đổi. Các kết quả chỉ có ở lần quét bằng cấu hình cũ được báo ở mức cảnh báo, kèm dòng chữ `(rule as it was before this change)`. Quy tắc chỉ đổi tên không tạo thêm kết quả nếu quy tắc mang tên mới báo chỗ khớp ở cùng phạm vi.

Trong CI, dùng `--protect-rules` để chuyển các cảnh báo này thành lỗi. Trong workflow GitHub Actions do scarlint tạo, giữ `fetch-depth: 0` và thay bước `check` bằng đoạn dưới đây.

```yaml
- run: npx --no-install scarlint check --since "$BASE_SHA" --protect-rules
  env:
    BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}
```

Người có quyền commit có thể bỏ qua hook của Git hoặc sửa workflow CI. Hãy bật bảo vệ nhánh và dùng `CODEOWNERS` để yêu cầu người phụ trách duyệt các thay đổi đối với `.scarlint/`, `sgconfig.yml`, các thư mục quy tắc hoặc quy tắc tiện ích khác đã cấu hình (nếu có) và tệp workflow CI (ví dụ `.github/workflows/scarlint.yml`).

## Bỏ qua một quy tắc

Dùng `// ast-grep-ignore: rule-id -- reason` để bỏ qua một quy tắc cụ thể. Chú thích thiếu mã quy tắc là lỗi trên các dòng được thêm. Chú thích có mã quy tắc tạo cảnh báo khi commit và trong CI, đồng thời báo cho trợ lý qua hook chỉnh sửa. Kiểm tra toàn bộ không báo các chú thích này. scarlint không ngăn được `git commit --no-verify` hay các chỉnh sửa thực hiện qua shell.

## Giới hạn

Quy tắc tìm mẫu trong cấu trúc mã của từng tệp. Quy tắc không thể lần theo quan hệ giữa các tệp, suy luận về kiểu dữ liệu, chứng minh chương trình chạy đúng logic hay phát hiện lỗi do các thao tác chạy đồng thời theo thứ tự khác nhau. Khi `learn` xác định lỗi không phù hợp để viết quy tắc, lệnh in lý do, gợi ý viết kiểm thử đơn vị, kiểm tra kiểu dữ liệu hoặc thêm ghi chú vào `AGENTS.md`, rồi kết thúc mà không lưu quy tắc.

## Quyền riêng tư và an toàn

`learn` gửi phần thay đổi, mô tả của bạn và thông điệp commit nếu có cho công cụ AI đã chọn, sau khi lọc thông tin có vẻ nhạy cảm. Khi thử lại, lệnh cũng gửi các lỗi kiểm chứng. Bộ lọc có thể bỏ sót thông tin. Chế độ tự động thử Claude Code, Codex rồi đến Grok. Bạn cũng có thể chọn công cụ riêng bằng `--agent custom` và đặt `SCARLINT_AGENT_CMD` thành một mảng JSON chứa lệnh và các đối số.

Các công cụ AI được hỗ trợ sẵn chạy trong thư mục tạm, với các chức năng bị tắt hoặc chỉ được phép đọc. scarlint không thu thập dữ liệu sử dụng và không yêu cầu khóa API riêng. Các quy tắc là dữ liệu YAML, không chứa mã lệnh thực thi và không tự sửa mã nguồn.

## Giữ quy tắc khi bỏ scarlint

Giữ lại `sgconfig.yml`, `.scarlint/rules/` và `.scarlint/tests/`. Đây là các tệp theo định dạng ast-grep. Chạy `ast-grep scan` và `ast-grep test --skip-snapshot-tests` từ thư mục gốc của dự án.

Để gỡ scarlint, hãy bỏ gói khỏi dự án và xóa các mục gọi scarlint trong hook trước commit của Git và trong cài đặt trợ lý đã bật (`.claude/settings.json`, `.codex/hooks.json` hoặc `.gemini/settings.json`). Xóa `.github/workflows/scarlint.yml` nếu scarlint đã tạo tệp đó. Bạn cũng có thể xóa `.scarlint/discarded.json`, `.scarlint/pending/`, `.scarlint/state.json` và các mục dành cho hàng đợi và số lần phát hiện trong `.scarlint/.gitignore`.

## Lựa chọn khác

- Taskless CLI là một lựa chọn khác để kiểm tra thay đổi khi dùng trợ lý AI viết mã.
- Semgrep quét mã bằng định dạng quy tắc và bộ quy tắc có sẵn của riêng mình.
- Viết quy tắc ast-grep bằng tay nếu bạn muốn tự đặt mẫu và ví dụ.

## Giấy phép

[MIT](LICENSE).

## Nhập quy ước hiện có

Chạy `npx scarlint import` để tìm tệp hướng dẫn trong kho mã nguồn, hoặc chỉ định tệp:

```sh
npx scarlint import AGENTS.md --yes
```

Với `--yes`, import tự động lưu quy tắc đã kiểm chứng có tối đa 10 chỗ khớp hiện có khi đánh giá thành công. Với quy tắc tạo mới đã vượt qua kiểm tra độc lập, phản đối `misses_violation` còn lại ở lượt thử cuối được hiển thị dưới dạng ghi chú `May miss:` và vẫn cho phép lưu. Phản đối ở các lượt trước được gửi lại để thử tiếp. Cảnh báo sai (`flags_allowed`), tên không được nêu, thông báo mâu thuẫn, kiểm tra độc lập thất bại và phản hồi đánh giá độ phù hợp thất bại hoặc không hợp lệ đưa quy tắc đã kiểm chứng vào hàng đợi duyệt. Quy tắc có sẵn cũng chờ duyệt nếu phản đối về độ phù hợp vẫn còn hiệu lực. Liên kết tượng trưng mặc định bị hỏng hoặc có vòng lặp được bỏ qua kèm thông báo. Liên kết tượng trưng được chỉ định trực tiếp, `sgconfig.yml` và các tệp trong `.scarlint/` bị từ chối làm tệp hướng dẫn.

Lệnh liệt kê quy ước có thể kiểm tra bằng cú pháp, quy ước đã có quy tắc và quy ước không thể kiểm tra. Khi chạy không tương tác và thiếu `--yes`, lệnh chỉ in kế hoạch. Tệp hướng dẫn không bị sửa đổi.
Import: quy tắc tạo mới cần tối đa 7 lần gọi AI trong 3 lượt thử, gồm kiểm tra độc lập bằng 3 đoạn mã vi phạm và 3 đoạn mã tuân thủ, rồi đánh giá độ phù hợp của YAML và tối đa 5 kết quả khớp hiện có. Các bước tạo và đánh giá quy tắc nhận tiêu đề gần nhất cùng tối đa 3 dòng trước và sau câu hướng dẫn. Các đoạn mã độc lập được dùng lại qua các lượt thử. Lỗi đánh giá được gửi lại cho AI để sửa quy tắc. Phản đối về mã được kiểm tra bằng cách quét đoạn mã. Quy tắc có sẵn được đánh giá độ phù hợp một lần. Khi duyệt tương tác, câu và ngữ cảnh được hiển thị trước quy tắc. Khi không có diff hay glob đường dẫn, kiểm chứng quét trực tiếp các tệp đã kiểm tra với cấu hình riêng. Đọc quy tắc trước khi xóa câu hướng dẫn.

## Duyệt hàng đợi

- `npx scarlint pending` liệt kê đề xuất theo mã, kèm câu hướng dẫn gốc nếu có, thông báo của quy tắc, lý do chờ duyệt và số chỗ đã khớp.
- `npx scarlint review [id...]` duyệt cả hàng đợi hoặc các đề xuất được chọn trong phiên dòng lệnh tương tác. Lệnh hỏi bạn muốn chấp nhận, loại, bỏ qua hay thoát. Nếu chọn chấp nhận, lệnh kiểm chứng lại đề xuất và chỉ hỏi lần hai nếu nội dung quy tắc thay đổi. Nếu bạn từ chối phiên bản mới hoặc kiểm chứng lại thất bại, đề xuất vẫn nằm trong hàng đợi và lệnh tiếp tục duyệt.
- `npx scarlint accept <id...>` kiểm chứng lại rồi lưu đề xuất mà không hỏi xác nhận. `npx scarlint discard <id...>` loại đề xuất và lưu quyết định đối với các câu hướng dẫn đã nhập. Cả hai lệnh đều kiểm tra tất cả mã trước khi thay đổi.

Ví dụ dùng các mã từ `pending`:

```sh
npx scarlint pending
npx scarlint review no-console-log
npx scarlint accept no-eval no-debugger
npx scarlint discard no-alert
```

Commit `.scarlint/discarded.json` để chia sẻ quyết định loại đề xuất với nhóm. Đề xuất nhập còn chờ duyệt hoặc đã bị loại đánh dấu cả câu hướng dẫn chứa đoạn trích là đã xử lý. Lệnh so khớp tệp nguồn, tiêu đề Markdown gần nhất phía trên và câu đã chuẩn hóa. Chuyển câu sang dòng khác dưới cùng tiêu đề vẫn được tính là đã xử lý. Dùng `npx scarlint import --again` để bỏ qua hàng đợi và các quyết định loại đề xuất trong lần chạy đó.
