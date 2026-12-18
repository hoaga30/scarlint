import type { Candidate, Examples } from "./types.js";

export interface StarterRule {
  group: "typescript" | "python";
  candidate: Candidate;
}

function rule(group: StarterRule["group"], ruleYaml: string, examples: Examples): StarterRule {
  return { group, candidate: { ruleYaml, examples } };
}

export const starterRules: readonly StarterRule[] = [
  rule("typescript", `id: no-skipped-tests
language: TypeScript
severity: error
message: "Call it, test, or describe directly. Remove .skip, .only, xit, xtest, xdescribe, fit, and fdescribe."
rule:
  any:
    - kind: call_expression
      has:
        field: function
        all:
          - has:
              stopBy: end
              kind: identifier
              regex: '^(it|test|describe)$'
          - has:
              stopBy: end
              kind: property_identifier
              regex: '^(skip|only)$'
    - kind: call_expression
      all:
        - has:
            field: function
            kind: identifier
            regex: '^(xit|xtest|xdescribe|fit|fdescribe)$'
        - has:
            field: arguments
            has:
              nthChild:
                position: 1
                ofRule:
                  not:
                    kind: comment
              any:
                - kind: string
                - kind: template_string
`, {
    valid: [
      'it("runs", () => {});',
      "queue.skip(1);",
      'test.each([1])("row", () => {});',
      "fit(sizeAt(index));",
      'describe.skipIf(false, "later", () => {});',
    ],
    invalid: [
      'it.skip("later", () => {});',
      'test.only("focus", () => {});',
      'describe.skip.each([1])("row", () => {});',
      'xit("hidden", () => {});',
      'fdescribe(`focus`, () => {});',
    ],
  }),
  rule("typescript", `id: no-ts-suppress
language: TypeScript
severity: error
message: "Remove @ts-ignore and @ts-nocheck. Use @ts-expect-error with a short reason."
rule:
  kind: comment
  regex: '@ts-(ignore|nocheck)([^A-Za-z0-9_-]|$)'
`, {
    valid: [
      "// @ts-expect-error missing field\nconst ready = 1;\n",
      'const text = "@ts-ignore";\n',
      "// ts-ignore is not a directive here\nconst ready = 1;\n",
    ],
    invalid: [
      "// @ts-ignore\nconst ready = 1;\n",
      "/* @ts-nocheck */\nconst ready = 1;\n",
      "// @ts-ignore until the types land\nconst ready = 1;\n",
    ],
  }),
  rule("typescript", `id: no-as-any
language: TypeScript
severity: error
message: "Replace as any with a specific type, or use as unknown and narrow the value."
rule:
  kind: as_expression
  has:
    kind: predefined_type
    regex: '^any$'
`, {
    valid: [
      "const value = input as unknown;\n",
      "const value = input as string;\n",
      "const value = input as unknown as string;\n",
      "const value = x as Handler<any, any>;\n",
      "const value = x as any[];\n",
    ],
    invalid: [
      "const value = input as any;\n",
      "const value = input as any as string;\n",
      "function take(input: string) { return input as any; }\n",
      "const node = { ref: (props as any).ref } as unknown as Node;\n",
    ],
  }),
  rule("typescript", `id: no-blanket-eslint-disable
language: TypeScript
severity: error
message: "Name the eslint rules to disable, for example eslint-disable-next-line no-console."
rule:
  kind: comment
  regex: 'eslint-disable(-next-line|-line)?(\\s+--[^\\n]*)?\\s*(\\*/)?\\s*$'
`, {
    valid: [
      "// eslint-disable-next-line no-console\nconsole.log(value);\n",
      "/* eslint-disable no-alert */\nalert(value);\n",
      "// eslint-enable\nconst ready = 1;\n",
    ],
    invalid: [
      "// eslint-disable-next-line\nconst ready = 1;\n",
      "/* eslint-disable */\nconst ready = 1;\n",
      "// eslint-disable-line\nconst ready = 1;\n",
      "// eslint-disable -- legacy file\nconst ready = 1;\n",
    ],
  }),
  rule("typescript", `id: no-empty-catch
language: TypeScript
severity: error
message: "Handle the caught error, or add a comment that says why the catch block is empty."
rule:
  kind: catch_clause
  has:
    stopBy: neighbor
    kind: statement_block
    regex: '^\\{\\s*\\}$'
`, {
    valid: [
      "try { run(); } catch (error) { console.error(error); }\n",
      "try { run(); } catch (error) { /* missing file is fine */ }\n",
      "try { run(); } catch (error) { throw error; }\n",
    ],
    invalid: [
      "try { run(); } catch (error) {}\n",
      "try { run(); } catch {}\n",
      "try { run(); } catch (error) {\n}\n",
    ],
  }),
  rule("typescript", `id: no-tls-verify-off
language: TypeScript
severity: error
message: "Keep TLS verification on. Use rejectUnauthorized: true and do not set NODE_TLS_REJECT_UNAUTHORIZED to 0."
rule:
  any:
    - kind: pair
      all:
        - has:
            field: key
            stopBy: neighbor
            regex: '^["'']?rejectUnauthorized["'']?$'
        - has:
            field: value
            stopBy: neighbor
            regex: '^false$'
    - kind: assignment_expression
      all:
        - has:
            field: left
            stopBy: neighbor
            pattern: process.env.NODE_TLS_REJECT_UNAUTHORIZED
        - has:
            field: right
            stopBy: neighbor
            any:
              - regex: '^0$'
              - regex: '^["'']0["'']$'
`, {
    valid: [
      "const options = { rejectUnauthorized: true };\n",
      'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "1";\n',
      "const rejectUnauthorized = false;\n",
      "interface Options { rejectUnauthorized: false; }\n",
    ],
    invalid: [
      "const options = { rejectUnauthorized: false };\n",
      'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";\n',
      "process.env.NODE_TLS_REJECT_UNAUTHORIZED = 0;\n",
    ],
  }),
  rule("typescript", `id: no-async-foreach
language: TypeScript
severity: error
message: "Await items in a for...of loop instead of passing an async function to forEach."
rule:
  kind: call_expression
  all:
    - has:
        field: function
        stopBy: neighbor
        kind: member_expression
        has:
          field: property
          stopBy: neighbor
          regex: '^forEach$'
    - has:
        field: arguments
        stopBy: neighbor
        all:
          - regex: '^\\(\\s*async\\b'
          - has:
              stopBy: neighbor
              any:
                - kind: arrow_function
                  regex: '^async\\b'
                - kind: function_expression
                  regex: '^async\\b'
`, {
    valid: [
      "items.forEach((item) => { item(); });\n",
      "items.forEach(function (item) { item(); });\n",
      "items.forEach(async);\n",
    ],
    invalid: [
      "items.forEach(async (item) => { await item(); });\n",
      "items.forEach(async function (item) { await item(); });\n",
      "items.forEach(async item => item);\n",
    ],
  }),
  rule("typescript", `id: no-async-promise-executor
language: TypeScript
severity: error
message: "Pass a non-async function to new Promise, and move await into the function that calls it."
rule:
  kind: new_expression
  all:
    - has:
        field: constructor
        stopBy: neighbor
        kind: identifier
        regex: '^Promise$'
    - has:
        kind: arguments
        stopBy: neighbor
        all:
          - regex: '^\\(\\s*async\\b'
          - has:
              stopBy: neighbor
              any:
                - kind: arrow_function
                  regex: '^async\\b'
                - kind: function_expression
                  regex: '^async\\b'
`, {
    valid: [
      "new Promise((resolve) => { resolve(1); });\n",
      "new Promise(executor);\n",
      "Promise.resolve(async () => 1);\n",
    ],
    invalid: [
      "new Promise(async (resolve) => { resolve(1); });\n",
      "new Promise(async function (resolve) { resolve(1); });\n",
    ],
  }),
  rule("typescript", `id: no-eval
language: TypeScript
severity: error
message: "Call an existing function instead of using eval or the Function constructor."
rule:
  any:
    - kind: call_expression
      has:
        field: function
        stopBy: neighbor
        kind: identifier
        regex: '^(eval|Function)$'
    - kind: new_expression
      has:
        field: constructor
        stopBy: neighbor
        kind: identifier
        regex: '^Function$'
`, {
    valid: [
      "obj.eval();\n",
      "evaluate(code);\n",
      "new FunctionFactory();\n",
      '(0, eval)("1");\n',
    ],
    invalid: [
      "eval(code);\n",
      'const fn = new Function("a", "return a;");\n',
      'const result = eval("1");\n',
      'Function("return 1");\n',
    ],
  }),
  rule("python", `id: no-skipped-tests-py
language: Python
severity: error
message: "Remove pytest.mark.skip and unittest.skip. Use pytest.mark.skipif when a test depends on a condition."
rule:
  any:
    - pattern: '@pytest.mark.skip'
    - pattern: '@pytest.mark.skip($$$ARGS)'
    - pattern: '@unittest.skip($$$ARGS)'
`, {
    valid: [
      "@pytest.mark.skipif(missing, reason=\"later\")\ndef test_one():\n    assert True\n",
      "def test_two():\n    pytest.skip(\"later\")\n",
      "def test_three():\n    assert True\n",
    ],
    invalid: [
      "@pytest.mark.skip\ndef test_one():\n    assert True\n",
      "@pytest.mark.skip(reason=\"later\")\ndef test_two():\n    assert True\n",
      "@unittest.skip(\"later\")\ndef test_three():\n    assert True\n",
    ],
  }),
  rule("python", `id: no-silent-except-py
language: Python
severity: error
message: "Log or raise the error in a bare except, Exception, or BaseException handler. If you use pass or ..., add a comment inside the handler giving the reason."
rule:
  kind: except_clause
  all:
    - any:
        - not:
            has:
              field: value
              regex: '^'
        - has:
            field: value
            precedes:
              stopBy: end
              kind: block
              nthChild: 2
            any:
              - kind: identifier
                regex: '^(Exception|BaseException)$'
              - kind: as_pattern
                has:
                  kind: identifier
                  regex: '^(Exception|BaseException)$'
    - has:
        kind: block
        regex: '^(pass|\\.\\.\\.)[ \\t]*;?\\s*$'
        has:
          any:
            - kind: pass_statement
            - kind: expression_statement
              has:
                kind: ellipsis
    - not:
        has:
          stopBy: end
          kind: comment
`, {
    valid: [
      "try:\n    work()\nexcept KeyError:\n    pass\n",
      "try:\n    work()\nexcept Exception:\n    pass  # expected when the file is missing\n",
      "try:\n    work()\nexcept Exception:\n    pass\n    # expected when the file is missing\n",
      "try:\n    work()\nexcept Exception:\n    # expected when the file is missing\n    ...\n",
      "try:\n    work()\nexcept KeyError as Exception:\n    ...\n",
    ],
    invalid: [
      "try:\n    work()\nexcept:\n    pass\n",
      "try:\n    work()\nexcept Exception:\n    ...\n",
      "try:\n    work()\nexcept BaseException:\n    pass\n",
      "try:\n    work()\nexcept Exception as err:\n    pass\n",
      "try:\n    work()\nexcept Exception:\n    pass\n# Handle missing keys separately.\nexcept KeyError:\n    raise\n",
    ],
  }),
  rule("python", `id: no-mutable-default-py
language: Python
severity: error
message: "Use None as the default and create the list, dict, or set inside the function body."
rule:
  any:
    - kind: default_parameter
    - kind: typed_default_parameter
  has:
    stopBy: neighbor
    any:
      - kind: list
      - kind: dictionary
      - kind: set
      - all:
          - kind: call
          - has:
              stopBy: neighbor
              kind: identifier
              regex: '^(list|dict|set)$'
          - has:
              stopBy: neighbor
              kind: argument_list
              regex: '^\\(\\s*\\)$'
`, {
    valid: [
      "def first(items=None):\n    return items\n",
      "def second(items: list = None):\n    return items\n",
      "def third(names=()):\n    return names\n",
      "def fourth(items=list(seed)):\n    return items\n",
    ],
    invalid: [
      "def first(items=[]):\n    return items\n",
      "def second(data={}):\n    return data\n",
      "def third(names=set()):\n    return names\n",
      "def fourth(rows: list = list()):\n    return rows\n",
      "def fifth(seen: set = {1}):\n    return seen\n",
    ],
  }),
  rule("python", `id: requests-timeout-py
language: Python
severity: error
message: "Pass a timeout keyword to requests.get, post, put, patch, delete, head, options, or request."
rule:
  any:
    - pattern: requests.get($$$ARGS)
    - pattern: requests.post($$$ARGS)
    - pattern: requests.put($$$ARGS)
    - pattern: requests.patch($$$ARGS)
    - pattern: requests.delete($$$ARGS)
    - pattern: requests.head($$$ARGS)
    - pattern: requests.options($$$ARGS)
    - pattern: requests.request($$$ARGS)
  has:
    field: arguments
    kind: argument_list
    stopBy: neighbor
    not:
      has:
        any:
          - kind: keyword_argument
            has:
              field: name
              stopBy: neighbor
              regex: '^timeout$'
          - kind: dictionary_splat
`, {
    valid: [
      "requests.get(url, timeout=5)\n",
      "requests.post(url, data, timeout=5)\n",
      "requests.get(url, **options)\n",
    ],
    invalid: [
      "requests.get(url)\n",
      "requests.post(url, json={**payload})\n",
      "requests.get(url, headers=sign(timeout=1))\n",
      "requests.request(\"GET\", url, headers=headers)\n",
      "requests.delete(url, params=params)\n",
    ],
  }),
  rule("python", `id: no-tls-verify-off-py
language: Python
severity: error
message: "Keep certificate checks. Remove verify=False and do not call ssl._create_unverified_context."
rule:
  any:
    - kind: keyword_argument
      inside:
        kind: argument_list
      all:
        - has:
            field: name
            regex: '^verify$'
        - has:
            field: value
            kind: 'false'
        - not:
            inside:
              kind: argument_list
              inside:
                kind: call
                has:
                  field: function
                  kind: attribute
                  has:
                    field: attribute
                    regex: '^decode$'
    - pattern: ssl._create_unverified_context
`, {
    valid: [
      "requests.get(url, verify=True)\n",
      "ssl.create_default_context()\n",
      "requests.get(url, timeout=5)\n",
      "jwt.decode(token, verify=False)\n",
    ],
    invalid: [
      "requests.get(url, verify=False)\n",
      "ssl._create_unverified_context()\n",
      "context = ssl._create_unverified_context\n",
    ],
  }),
  rule("python", `id: no-shell-true-py
language: Python
severity: error
message: "Pass an argument list to subprocess without shell=True, and replace os.system with subprocess.run."
rule:
  any:
    - all:
        - any:
            - pattern: subprocess.run($$$ARGS)
            - pattern: subprocess.call($$$ARGS)
            - pattern: subprocess.check_call($$$ARGS)
            - pattern: subprocess.check_output($$$ARGS)
            - pattern: subprocess.Popen($$$ARGS)
        - has:
            field: arguments
            kind: argument_list
            has:
              kind: keyword_argument
              all:
                - has:
                    field: name
                    regex: '^shell$'
                - has:
                    field: value
                    kind: 'true'
    - pattern: os.system($$$ARGS)
`, {
    valid: [
      "subprocess.run(cmd)\n",
      "subprocess.run(cmd, shell=False)\n",
      "subprocess.run(build(cmd, shell=True))\n",
      "runner.system(cmd)\n",
    ],
    invalid: [
      "subprocess.run(cmd, shell=True)\n",
      "subprocess.Popen(cmd, shell=True)\n",
      "os.system(cmd)\n",
      "subprocess.check_output(cmd, shell=True)\n",
    ],
  }),
  rule("python", `id: no-blanket-ignore-py
language: Python
severity: error
message: "Add an error code, such as # type: ignore[attr-defined] or # noqa: F401."
rule:
  kind: comment
  any:
    - regex: 'type:\\s*ignore(\\s*$|\\s+[^\\[].*$)'
    - regex: 'noqa(\\s*$|\\s+[^:\\s].*$)'
`, {
    valid: [
      "value = names.missing  # type: ignore[attr-defined]\n",
      "import os  # noqa: F401\n",
      "value = 1  # checked nearby\n",
    ],
    invalid: [
      "value = names.missing  # type: ignore\n",
      "value = names.missing  # noqa\n",
      "value = names.missing  # noqa extra\n",
    ],
  }),
  rule("python", `id: no-unsafe-yaml-py
language: Python
severity: error
message: "Call yaml.safe_load, or pass SafeLoader or CSafeLoader to yaml.load."
rule:
  pattern: yaml.load($$$ARGS)
  any:
    - has:
        kind: argument_list
        stopBy: neighbor
        not:
          has:
            any:
              - kind: keyword_argument
                has:
                  field: name
                  regex: '^Loader$'
              - nthChild:
                  position: 2
                  ofRule:
                    not:
                      kind: comment
                regex: '^(yaml\\s*\\.\\s*)?C?SafeLoader$'
    - has:
        stopBy: end
        any:
          - pattern: yaml.Loader
          - pattern: yaml.UnsafeLoader
          - pattern: yaml.FullLoader
`, {
    valid: [
      "yaml.load(data, Loader=yaml.SafeLoader)\n",
      "yaml.load(data, yaml.SafeLoader)\n",
      "yaml.load(data, yaml.CSafeLoader)\n",
      "yaml.load(data, SafeLoader)\n",
      "yaml.load(data, CSafeLoader)\n",
    ],
    invalid: [
      "yaml.load(data)\n",
      "yaml.load(data, Loader=yaml.Loader)\n",
      "yaml.load(data, Loader=yaml.FullLoader)\n",
      "yaml.load(data, Loader=yaml.UnsafeLoader)\n",
    ],
  }),
  rule("python", `id: no-eval-py
language: Python
severity: error
message: "Parse data or call a function instead of the built-in eval or exec."
rule:
  kind: call
  has:
    field: function
    stopBy: neighbor
    kind: identifier
    regex: '^(eval|exec)$'
`, {
    valid: [
      "model.eval()\n",
      "cursor.exec(query)\n",
      "evaluate(source)\n",
    ],
    invalid: [
      "eval(source)\n",
      "exec(source)\n",
      "result = eval(\"1 + 1\")\n",
    ],
  }),
];
