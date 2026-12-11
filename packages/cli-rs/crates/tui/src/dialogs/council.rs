//! Council is a composer mode, never a single selectable backend agent.
use opencode_local::model_pref::Model;

use crate::local::Local;
use crate::prelude::*;

pub fn show(local: &Rc<Local>) {
    local.dialogs.replace(
        bind!(local, |local, cx| {
            let options = (2..=4).map(|count| {
                SelectOption::new(format!("{count} models · {} turns", count * 2 + 1), count)
            }).collect();
            let mut props = SelectProps::new("Council: number of participants", options);
            props.description = Some("Models answer together, wait for the round, then discuss; the leader writes the final plan. No tools during discussion.".into());
            props.on_select = Some(Rc::new(bind!(local, |local, option: &SelectOption<usize>| {
                participant(&local, option.value, Vec::new());
            })));
            select::select(cx, props).0
        }, else View::new(&cx.app)),
        None,
        DialogOptions::default(),
    );
}

fn participant(local: &Rc<Local>, count: usize, selected: Vec<Model>) {
    local.dialogs.replace(
        bind!(local, |local, cx| {
            let selected = selected.clone();
            let excluded = selected.clone();
            let options: select::Options<Model> = Rc::new(bind!(local, |local, query: &str| {
                super::model::options(&local, query).into_iter()
                    .filter(|option| !excluded.contains(&option.value)).collect()
            }));
            let mut props = SelectProps::dynamic(format!("Council: model {}/{count}", selected.len() + 1), options);
            props.skip_filter = true;
            props.description = Some("Choose a connected model. Escape cancels without changing the current mode.".into());
            props.on_select = Some(Rc::new(bind!(local, |local, option: &SelectOption<Model>| {
                let mut next = selected.clone();
                next.push(option.value.clone());
                if next.len() == count { leader(&local, next); }
                else { participant(&local, count, next); }
            })));
            select::select(cx, props).0
        }, else View::new(&cx.app)),
        None,
        DialogOptions::default(),
    );
}

fn leader(local: &Rc<Local>, selected: Vec<Model>) {
    local.dialogs.replace(
        bind!(local, |local, cx| {
            let selected = selected.clone();
            let options = selected.iter().enumerate().map(|(index, model)| {
                SelectOption::new(format!("{}/{}", model.provider_id, model.model_id), index)
            }).collect();
            let mut props = SelectProps::new("Council: select leader and enable", options);
            props.description = Some("The leader synthesizes the discussion. Type your task normally; /council stop interrupts it.".into());
            props.on_select = Some(Rc::new(bind!(local, |local, option: &SelectOption<usize>| {
                let participants: Vec<_> = selected.iter().enumerate().map(|(index, model)| serde_json::json!({
                    "name": format!("{}. {}", index + 1, local.model_info(model).map(|info| info.name).unwrap_or_else(|| model.model_id.clone()).chars().filter(|ch| !ch.is_control()).take(30).collect::<String>()),
                    "providerID": model.provider_id,
                    "modelID": model.model_id,
                })).collect();
                local.set_council(Some(serde_json::json!({
                    "version": 1,
                    "maxTurns": participants.len() * 2 + 1,
                    "participants": participants,
                    "synthesizer": option.value,
                    "rounds": 1,
                })));
                local.dialogs.clear();
                local.toasts.show(ToastOptions::new(Variant::Info, "Council enabled. Type a task; choose a normal agent to return to chat."));
            })));
            select::select(cx, props).0
        }, else View::new(&cx.app)),
        None,
        DialogOptions::default(),
    );
}
