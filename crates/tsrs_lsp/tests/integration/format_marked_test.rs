// Not a Go test: formatting a document whose text starts with a byte order mark (U+FEFF). tsgo deletes the mark or
// counts it as a column of indentation (docs/DEFAULTS.md, "Language server"); tsrs returns the edits of the same
// text without the mark.

use std::sync::Arc;

use tsrs_lsproto as lsproto;

#[cfg(all(target_os = "linux", target_env = "gnu"))]
use crate::isolated::in_child;
use crate::lsptestutil::{
    CloseClient, LSPClient, acknowledge_registrations, new_lsp_client, test_server_options,
};

const MARK: &str = "\u{FEFF}";
const ROOT: &str = "/home/projects/p";
const FUNCTION: &str = "export function f() {\n  return 1;\n}\n";

#[derive(Clone, Copy)]
enum Request {
    Document,
    /// The lines from the start of the first to the end of the last.
    Lines(u32, u32),
    /// The character was typed at the end of the line.
    Typed(u32, &'static str),
}

struct Case {
    name: &'static str,
    text: &'static str,
    request: Request,
    formatted: &'static str,
}

const CASES: &[Case] = &[
    Case {
        name: "license header",
        text: "/*\n * License\n */\nexport const count = 1;\n",
        request: Request::Document,
        formatted: "/*\n * License\n */\nexport const count = 1;\n",
    },
    Case {
        name: "JSDoc",
        text: "/**\n * Doc\n */\nexport function f() {\n  return 1;\n}\n",
        request: Request::Document,
        formatted: "/**\n * Doc\n */\nexport function f() {\n  return 1;\n}\n",
    },
    Case {
        name: "formatted document",
        text: FUNCTION,
        request: Request::Document,
        formatted: FUNCTION,
    },
    Case { name: "body line", text: FUNCTION, request: Request::Lines(1, 1), formatted: FUNCTION },
    Case {
        name: "body and brace",
        text: FUNCTION,
        request: Request::Lines(1, 2),
        formatted: FUNCTION,
    },
    Case {
        name: "semicolon in the body",
        text: FUNCTION,
        request: Request::Typed(1, ";"),
        formatted: FUNCTION,
    },
    Case {
        name: "first line",
        text: "  export const count=1;\n",
        request: Request::Document,
        formatted: "export const count = 1;\n",
    },
    Case {
        name: "semicolon on the first line",
        text: "const a=1;\n",
        request: Request::Typed(0, ";"),
        formatted: "const a = 1;\n",
    },
    Case {
        name: "shebang",
        text: "#!/usr/bin/env node\nconst a=1;\n",
        request: Request::Document,
        formatted: "#!/usr/bin/env node\nconst a = 1;\n",
    },
];

fn start_client(files: &[(&str, &str)]) -> (Arc<LSPClient>, CloseClient) {
    let (client, close_client) =
        new_lsp_client(test_server_options(ROOT, files), Some(acknowledge_registrations()));
    let (msg, _) =
        client.send_request(lsproto::INITIALIZE_INFO, lsproto::InitializeParams::default());
    assert!(msg.error.is_none(), "initialize failed");
    client.send_notification(lsproto::INITIALIZED_INFO, lsproto::InitializedParams::default());
    client.server.init_complete().wait();
    (client, close_client)
}

fn open(client: &LSPClient, uri: &lsproto::DocumentUri, text: &str) {
    client.send_notification(
        lsproto::TEXT_DOCUMENT_DID_OPEN_INFO,
        lsproto::DidOpenTextDocumentParams {
            text_document: lsproto::TextDocumentItem {
                uri: uri.clone(),
                language_id: lsproto::LanguageKind::TYPE_SCRIPT,
                version: 0,
                text: text.to_string(),
            },
        },
    );
}

fn end_of_line(text: &str, line: u32) -> lsproto::Position {
    let content = text.split('\n').nth(line as usize).unwrap();
    let character = u32::try_from(content.encode_utf16().count()).unwrap();
    lsproto::Position { line, character }
}

fn format(
    client: &LSPClient,
    uri: &lsproto::DocumentUri,
    text: &str,
    request: Request,
) -> Vec<lsproto::TextEdit> {
    let text_document = lsproto::TextDocumentIdentifier { uri: uri.clone() };
    let mut options = lsproto::FormattingOptions::default();
    options.tab_size = 2;
    options.insert_spaces = true;
    let (msg, result) = match request {
        Request::Document => {
            let mut params = lsproto::DocumentFormattingParams::default();
            params.text_document = text_document;
            params.options = options;
            client.send_request(lsproto::TEXT_DOCUMENT_FORMATTING_INFO, params)
        }
        Request::Lines(first, last) => {
            let mut params = lsproto::DocumentRangeFormattingParams::default();
            params.text_document = text_document;
            params.options = options;
            params.range = lsproto::Range {
                start: lsproto::Position { line: first, character: 0 },
                end: end_of_line(text, last),
            };
            client.send_request(lsproto::TEXT_DOCUMENT_RANGE_FORMATTING_INFO, params)
        }
        Request::Typed(line, character) => client.send_request(
            lsproto::TEXT_DOCUMENT_ON_TYPE_FORMATTING_INFO,
            lsproto::DocumentOnTypeFormattingParams {
                text_document,
                options,
                position: end_of_line(text, line),
                ch: character.to_string(),
            },
        ),
    };
    assert!(msg.error.is_none(), "formatting failed: {:?}", msg.error);
    result.unwrap().text_edits.unwrap_or_default()
}

fn byte_offset(text: &str, position: lsproto::Position) -> usize {
    let line_start: usize =
        text.split_inclusive('\n').take(position.line as usize).map(str::len).sum();
    let mut units = 0;
    let before = text[line_start..].chars().take_while(|c| {
        units += c.len_utf16();
        units <= position.character as usize
    });
    line_start + before.map(char::len_utf8).sum::<usize>()
}

// The edits of a response are ordered and do not overlap.
fn apply(text: &str, edits: &[lsproto::TextEdit]) -> String {
    let mut result = text.to_string();
    for edit in edits.iter().rev() {
        let range = byte_offset(text, edit.range.start)..byte_offset(text, edit.range.end);
        result.replace_range(range, &edit.new_text);
    }
    result
}

#[test]
fn test_formatting_keeps_a_leading_mark_and_does_not_count_it() {
    let (client, close_client) = start_client(&[]);
    let mut failures = Vec::new();
    for (index, case) in CASES.iter().enumerate() {
        for mark in ["", MARK] {
            let uri = lsproto::DocumentUri::from(
                format!("file://{ROOT}/case{index}-{}.ts", mark.len()).as_str(),
            );
            let text = format!("{mark}{}", case.text);
            open(&client, &uri, &text);
            let formatted = apply(&text, &format(&client, &uri, &text, case.request));
            if formatted != format!("{mark}{}", case.formatted) {
                failures.push(format!("{} (mark: {}): {formatted:?}", case.name, !mark.is_empty()));
            }
        }
    }
    let _ = close_client.close();
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

// The text without the mark is parsed for each request: its memory must go with the request.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn test_formatting_a_marked_document_does_not_retain_memory() {
    const STATEMENTS: usize = 5_000;
    const WARMUP: usize = 3;
    const REQUESTS: usize = 10;
    // Each round makes three parses of more than 1 MiB.
    const GROWTH_LIMIT_KIB: u64 = 16 << 10;

    if !in_child("format_marked_test::test_formatting_a_marked_document_does_not_retain_memory") {
        return;
    }
    let (client, close_client) = start_client(&[]);
    let uri = lsproto::DocumentUri::from(format!("file://{ROOT}/large.ts").as_str());
    let text = format!("{MARK}{}", "export const value = [1, 2, 3];\n".repeat(STATEMENTS));
    open(&client, &uri, &text);
    let format_times = |times| {
        for _ in 0..times {
            assert_eq!(format(&client, &uri, &text, Request::Document), []);
            assert_eq!(format(&client, &uri, &text, Request::Lines(1, 1)), []);
            assert_eq!(format(&client, &uri, &text, Request::Typed(1, ";")), []);
        }
    };
    format_times(WARMUP);
    let before = rss_kib();
    format_times(REQUESTS);
    let growth = rss_kib().saturating_sub(before);
    let _ = close_client.close();
    assert!(growth < GROWTH_LIMIT_KIB, "resident memory grew by {growth} KiB");
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
unsafe extern "C" {
    fn malloc_trim(pad: usize) -> i32;
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn rss_kib() -> u64 {
    // SAFETY: glibc `malloc_trim` has no preconditions.
    unsafe { malloc_trim(0) };
    std::fs::read_to_string("/proc/self/smaps_rollup")
        .unwrap()
        .lines()
        .find_map(|line| line.strip_prefix("Rss:"))
        .and_then(|rest| rest.split_whitespace().next()?.parse().ok())
        .unwrap()
}
