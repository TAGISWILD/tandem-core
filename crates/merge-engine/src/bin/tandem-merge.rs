//! Git merge driver over the semantic merge engine.
//!
//!   git config merge.tandem.driver 'tandem-merge %O %A %B %P'
//!   echo '*.ts merge=tandem' >> .gitattributes
//!
//! Writes the result (with conflict markers if any) over %A, exits 0 when
//! clean and 1 when conflicted, as git expects. With TANDEM_MERGE_REPORT=<file>,
//! the structured outcome (PLAN.md §6.5) is also written there as JSON.

use std::{env, fs, process::ExitCode};

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let [base, ours, theirs, path] = args.as_slice() else {
        eprintln!("usage: tandem-merge <base> <ours> <theirs> <path>");
        return ExitCode::from(2);
    };
    let read = |p: &str| fs::read_to_string(p).map_err(|e| format!("{p}: {e}"));
    let (b, o, t) = match (read(base), read(ours), read(theirs)) {
        (Ok(b), Ok(o), Ok(t)) => (b, o, t),
        (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => {
            eprintln!("tandem-merge: {e}");
            return ExitCode::from(2);
        }
    };

    let outcome = merge_engine::merge(path, &b, &o, &t);
    if let Err(e) = fs::write(ours, &outcome.text) {
        eprintln!("tandem-merge: writing {ours}: {e}");
        return ExitCode::from(2);
    }
    if let Ok(report) = env::var("TANDEM_MERGE_REPORT") {
        let json = serde_json::to_string_pretty(&outcome).expect("outcome serialises");
        if let Err(e) = fs::write(&report, json) {
            eprintln!("tandem-merge: writing report {report}: {e}");
        }
    }
    for c in &outcome.conflicts {
        eprintln!(
            "tandem-merge: {path}: {:?} conflict in {}",
            c.kind,
            c.entity_key.as_deref().unwrap_or("(file)")
        );
    }
    if outcome.clean {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}
