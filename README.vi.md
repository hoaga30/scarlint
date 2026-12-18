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
| `init [--agent claude,codex] [--no-pre-commit] [--github-action]` | Thiết lập ast-grep và lệnh kiểm tra trước khi Git tạo commit. Chọn Claude Code, Codex hoặc cả hai để kiểm tra sau khi sửa tệp. Nếu đã có lệnh kiểm tra trước commit hoặc thư mục chứa lệnh được dùng chung, scarlint in ra dòng cần thêm. Có thể tạo quy trình GitHub Actions để chạy bài kiểm tra và quét mã. |
| `import [file...]` | Phân loại tệp hướng dẫn và tạo quy tắc đã kiểm chứng. Hỗ trợ `--agent`, `--timeout` và `--yes`. |
| `learn [description]` | Đề xuất và kiểm chứng quy tắc. Chọn một nguồn bằng `--commit <rev>`, `--staged`, `--worktree` hoặc `--no-diff` (cần mô tả). Dùng `--agent <name>` với `auto`, `claude`, `codex`, `grok` hoặc `custom`. Đặt thời gian chờ bằng `--timeout <seconds>` (mặc định 180 giây). Dùng `--yes` để lưu ngay, kèm `--allow-existing` nếu dự án đã có chỗ khớp. Khi chạy không có phiên dòng lệnh tương tác và không dùng `--yes`, scarlint lưu đề xuất để xem sau. |
| `add [id...] [--all]` | Liệt kê quy tắc có sẵn, hoặc kiểm chứng rồi lưu các quy tắc được chỉ định. `--all` thêm quy tắc có sẵn cho ngôn ngữ có trong các tệp Git đang theo dõi và các tệp chưa được theo dõi mà Git không bỏ qua. Mã không có trong danh sách là lỗi dùng lệnh. Quy tắc không vượt qua kiểm chứng được báo lỗi và lệnh tiếp tục với quy tắc khác. |
| `check [paths...] [--json]` hoặc `check --staged [--json]` hoặc `check --since <rev> [--json]` | Quét các đường dẫn đã chọn (mặc định là `.`) hoặc chỉ báo chỗ khớp trên những dòng được thêm trong phần Git chuẩn bị commit hoặc trong HEAD từ commit chung với phiên bản đã chỉ định. In cả cảnh báo. `--json` in kết quả dưới dạng mảng JSON. |
| `test` | Chạy các bài kiểm tra quy tắc của ast-grep và bỏ qua bài kiểm tra so sánh với kết quả đã lưu. |
| `list` | Hiện mã quy tắc, ngôn ngữ, mức độ, ngày tạo, nguồn và số lần quy tắc được kích hoạt qua kiểm tra staged hoặc hook trên máy này (mỗi kết quả tính một lần, không phải số chỗ khớp trong mã). |
| `accept [id]` | Liệt kê đề xuất đang chờ hoặc kiểm tra lại ví dụ, quét dự án hiện tại rồi lưu một đề xuất. Khi chấp nhận quy tắc, bạn cũng chấp nhận các chỗ khớp đã có; chúng không chặn commit cho đến khi có người sửa những dòng đó. |
| `prune [--days <days>] [--apply] [--yes]` | Liệt kê các quy tắc scarlint có bài kiểm tra thất bại, có mẫu đường dẫn không khớp tệp nào Git theo dõi, hoặc đã quá hạn mà chưa phát hiện lần nào trên máy này (mặc định 90 ngày). `--apply` xóa quy tắc đủ điều kiện sau khi hỏi xác nhận. `--yes` bỏ qua bước hỏi và là tùy chọn bắt buộc khi xóa trong phiên không tương tác. |
| `hook claude` hoặc `hook codex` | Đọc thông tin về lần sửa tệp của trợ lý từ đầu vào chuẩn. Báo chỗ khớp trên các dòng đã đổi, hoặc ở bất kỳ đâu trong tệp mới chưa được Git theo dõi. Trợ lý nhận kết quả qua đầu ra lỗi chuẩn. |
| `doctor` | Kiểm tra Git, ast-grep, quy tắc, bài kiểm tra, hook và một ví dụ vi phạm. |
| `--help`, `<command> --help`, `--version` | Xem cách dùng, trợ giúp cho từng lệnh hoặc phiên bản. `-h` cũng mở trợ giúp. |

Một số cửa sổ lệnh thay đổi mã thoát: `powershell -Command` đổi mọi lỗi thành `1`.

| Mã thoát | Ý nghĩa |
| --- | --- |
| `0` | Lệnh đã hoàn tất. Với `check`, không có kết quả ở mức lỗi. |
| `1` | `check` phát hiện lỗi, bài kiểm tra quy tắc thất bại hoặc có lỗi khi chạy. Nếu lệnh kiểm tra của trợ lý gặp lỗi nội bộ hoặc lỗi đầu vào thì trợ lý vẫn có thể tiếp tục. |
| `2` | Dùng sai lệnh hoặc lệnh kiểm tra của trợ lý tìm thấy chỗ khớp. |
| `3` | Đã lưu đề xuất để xem lại sau. |
| `4` | Không thể diễn đạt lỗi bằng quy tắc. |
| `5` | `learn` không kiểm chứng được quy tắc sau ba lần thử, `accept` không kiểm chứng lại được đề xuất, hoặc `add` không kiểm chứng được quy tắc có sẵn. |

## Bỏ qua một quy tắc

Dùng `// ast-grep-ignore: rule-id -- reason` để bỏ qua một quy tắc cụ thể. Chú thích thiếu mã quy tắc là lỗi trên các dòng được thêm. Chú thích có mã quy tắc tạo cảnh báo khi commit và trong CI, đồng thời báo cho trợ lý qua hook chỉnh sửa. Kiểm tra toàn bộ không báo các chú thích này. scarlint không ngăn được `git commit --no-verify` hay các chỉnh sửa thực hiện qua shell.

## Giới hạn

Quy tắc tìm mẫu trong cấu trúc mã của từng tệp. Quy tắc không thể lần theo quan hệ giữa các tệp, suy luận về kiểu dữ liệu, chứng minh chương trình chạy đúng logic hay phát hiện lỗi do các thao tác chạy đồng thời theo thứ tự khác nhau. Khi `learn` xác định lỗi không phù hợp để viết quy tắc, lệnh in lý do, gợi ý viết kiểm thử đơn vị, kiểm tra kiểu dữ liệu hoặc thêm ghi chú vào `AGENTS.md`, rồi kết thúc mà không lưu quy tắc.

## Quyền riêng tư và an toàn

`learn` gửi phần thay đổi, mô tả của bạn và thông điệp commit nếu có cho công cụ AI đã chọn, sau khi lọc thông tin có vẻ nhạy cảm. Khi thử lại, lệnh cũng gửi các lỗi kiểm chứng. Bộ lọc có thể bỏ sót thông tin. Chế độ tự động thử Claude Code, Codex rồi đến Grok. Bạn cũng có thể chọn công cụ riêng bằng `--agent custom` và đặt `SCARLINT_AGENT_CMD` thành một mảng JSON chứa lệnh và các đối số.

Các công cụ AI được hỗ trợ sẵn chạy trong thư mục tạm, với các chức năng bị tắt hoặc chỉ được phép đọc. scarlint không thu thập dữ liệu sử dụng và không yêu cầu khóa API riêng. Các quy tắc là dữ liệu YAML, không chứa mã lệnh thực thi và không tự sửa mã nguồn.

## Giữ quy tắc khi bỏ scarlint

Giữ lại `sgconfig.yml`, `.scarlint/rules/` và `.scarlint/tests/`. Đây là các tệp theo định dạng ast-grep. Chạy `ast-grep scan` và `ast-grep test --skip-snapshot-tests` từ thư mục gốc của dự án. Để gỡ scarlint, hãy bỏ gói khỏi dự án, xóa các mục gọi scarlint trong phần kiểm tra của Git và trợ lý AI, rồi xóa quy trình GitHub Actions do scarlint tạo nếu bạn đã bật.

## Lựa chọn khác

- Taskless CLI là một lựa chọn khác để kiểm tra thay đổi khi dùng trợ lý AI viết mã.
- Semgrep quét mã bằng định dạng quy tắc và bộ quy tắc có sẵn của riêng mình.
- Viết quy tắc ast-grep bằng tay nếu bạn muốn tự đặt mẫu và ví dụ.

## Giấy phép và tình trạng

[MIT](LICENSE). Phiên bản đầu v0.1.

## Nhập quy ước hiện có

Chạy `npx scarlint import` để tìm tệp hướng dẫn trong kho mã nguồn, hoặc chỉ định tệp:

```sh
npx scarlint import AGENTS.md --yes
```

Với `--yes`, import tự động lưu quy tắc đã kiểm chứng có tối đa 10 chỗ khớp hiện có khi đánh giá thành công. Với quy tắc tạo mới đã vượt qua kiểm tra độc lập, phản đối `misses_violation` còn lại ở lượt thử cuối được hiển thị dưới dạng ghi chú `May miss:` và vẫn cho phép lưu. Phản đối ở các lượt trước được gửi lại để thử tiếp. Cảnh báo sai (`flags_allowed`), tên không được nêu, thông báo mâu thuẫn, kiểm tra độc lập thất bại và phản hồi đánh giá độ phù hợp thất bại hoặc không hợp lệ khiến quy tắc đã kiểm chứng chờ `scarlint accept`. Quy tắc có sẵn cũng chờ duyệt nếu phản đối về độ phù hợp vẫn còn hiệu lực. Liên kết tượng trưng mặc định bị hỏng hoặc có vòng lặp được bỏ qua kèm thông báo. Liên kết tượng trưng được chỉ định trực tiếp, `sgconfig.yml` và các tệp trong `.scarlint/` bị từ chối làm tệp hướng dẫn.

Lệnh liệt kê quy ước có thể kiểm tra bằng cú pháp, quy ước đã có quy tắc và quy ước không thể kiểm tra. Khi chạy không tương tác và thiếu `--yes`, lệnh chỉ in kế hoạch. Tệp hướng dẫn không bị sửa đổi.
Import: quy tắc tạo mới cần tối đa 7 lần gọi AI trong 3 lượt thử, gồm kiểm tra độc lập bằng 3 đoạn mã vi phạm và 3 đoạn mã tuân thủ, rồi đánh giá độ phù hợp của YAML và tối đa 5 kết quả khớp hiện có. Các bước tạo và đánh giá quy tắc nhận tiêu đề gần nhất cùng tối đa 3 dòng trước và sau câu hướng dẫn. Các đoạn mã độc lập được dùng lại qua các lượt thử. Lỗi đánh giá được gửi lại cho AI để sửa quy tắc. Phản đối về mã được kiểm tra bằng cách quét đoạn mã. Quy tắc có sẵn được đánh giá độ phù hợp một lần. Khi duyệt tương tác, câu và ngữ cảnh được hiển thị trước quy tắc. Khi không có diff hay glob đường dẫn, kiểm chứng quét trực tiếp các tệp đã kiểm tra với cấu hình riêng. Mã thoát là 5 nếu kiểm chứng thất bại, 3 nếu còn quy tắc chờ duyệt, và 0 trong các trường hợp còn lại. Đọc quy tắc trước khi xóa câu hướng dẫn.
