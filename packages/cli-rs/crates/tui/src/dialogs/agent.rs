//! Agent picker.

use crate::local::Local;
use crate::prelude::*;

pub fn show(local: &Rc<Local>) {
    local.dialogs.replace(
        bind!(local, |local, cx| {
            let mut options: Vec<_> = local
                .agents()
                .into_iter()
                .map(|agent| {
                    let option = SelectOption::new(agent.id.0.clone(), agent.id.0);
                    match agent.description {
                        Some(description) => option.description(description),
                        None => option,
                    }
                })
                .collect();
            options.insert(0, SelectOption::new("Council — choose participants", "__council".to_owned())
                .description("Separate discussion mode: 2–4 models, then a final plan"));
            let mut props = SelectProps::new("Select mode / agent", options);
            props.search_in_title = true;
            props.title_placeholder = Some("Search agents".to_owned());
            props.current = if local.council().is_some() { Some("__council".into()) } else { local.agent().map(|agent| agent.id.0) };
            props.on_select = Some(Rc::new(bind!(local, |local, option: &SelectOption<String>| {
                if option.value == "__council" {
                    super::council::show(&local);
                    return;
                }
                local.set_council(None);
                local.set_agent(&option.value);
                local.dialogs.clear();
            })));
            select::select(cx, props).0
        }, else View::new(&cx.app)),
        None,
        DialogOptions::default(),
    );
}
