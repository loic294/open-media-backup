use super::{blocking, CmdResult, Shared};
use crate::plan::WorkspaceContext;
use crate::store::analysis::{
    AnalysisFilter, AnalysisJobPage, AnalysisJobsRequest, AnalysisSummary,
};
use crate::transfer::{CheckScope, ConflictDecision, TransferJob};
use crate::wipe::{WipeMethod, WipePlan};
use tauri::State;

#[tauri::command]
pub async fn run_flow(
    state: State<'_, Shared>,
    project_id: String,
    flow_id: String,
) -> CmdResult<String> {
    blocking(&state, move |s| s.core.run_flow(&project_id, &flow_id)).await
}

#[tauri::command]
pub async fn run_all(state: State<'_, Shared>, project_id: String) -> CmdResult<Vec<String>> {
    blocking(&state, move |s| s.core.run_all(&project_id)).await
}

#[tauri::command]
pub async fn run_workspace_flow(
    state: State<'_, Shared>,
    context: WorkspaceContext,
    flow_id: String,
) -> CmdResult<String> {
    blocking(&state, move |s| {
        s.core.run_workspace_flow(&context, &flow_id)
    })
    .await
}

#[tauri::command]
pub async fn run_workspace_all(
    state: State<'_, Shared>,
    context: WorkspaceContext,
) -> CmdResult<Vec<String>> {
    blocking(&state, move |s| s.core.run_workspace_all(&context)).await
}

#[tauri::command]
pub async fn check_workspace_destination(
    state: State<'_, Shared>,
    context: WorkspaceContext,
    destination_id: String,
    scope: Option<CheckScope>,
) -> CmdResult<Vec<String>> {
    blocking(&state, move |s| {
        s.core.check_workspace_destination_scoped(
            &context,
            &destination_id,
            scope.unwrap_or_default(),
        )
    })
    .await
}

#[tauri::command]
pub async fn run_workspace_destination(
    state: State<'_, Shared>,
    context: WorkspaceContext,
    destination_id: String,
) -> CmdResult<Vec<String>> {
    blocking(&state, move |s| {
        s.core.run_workspace_destination(&context, &destination_id)
    })
    .await
}

#[tauri::command]
pub fn resolve_transfer_conflict(
    state: State<'_, Shared>,
    job_id: String,
    request_id: String,
    decision: ConflictDecision,
    apply_to_remaining: bool,
) -> CmdResult<()> {
    state
        .core
        .transfers
        .resolve_conflict(&job_id, &request_id, decision, apply_to_remaining)
}

#[tauri::command]
pub fn set_transfer_paused(state: State<'_, Shared>, job_id: String, paused: bool) {
    state.core.transfers.set_paused(&job_id, paused);
}

#[tauri::command]
pub fn set_all_paused(state: State<'_, Shared>, paused: bool) {
    state.core.transfers.set_all_paused(paused);
}

#[tauri::command]
pub fn cancel_transfer(state: State<'_, Shared>, job_id: String) {
    state.core.transfers.cancel(&job_id);
}

#[tauri::command]
pub fn list_transfers(state: State<'_, Shared>) -> Vec<TransferJob> {
    state.core.transfers.jobs()
}

#[tauri::command]
pub async fn get_speed_analysis(
    state: State<'_, Shared>,
    req: AnalysisFilter,
) -> CmdResult<AnalysisSummary> {
    blocking(&state, move |s| {
        if let Some(error) = s.core.transfers.analysis_storage_error() {
            return Err(error);
        }
        s.core
            .store
            .get_speed_analysis(&req)
            .map_err(|error| error.to_string())
    })
    .await
}

#[tauri::command]
pub async fn list_speed_analysis_jobs(
    state: State<'_, Shared>,
    req: AnalysisJobsRequest,
) -> CmdResult<AnalysisJobPage> {
    blocking(&state, move |s| {
        if let Some(error) = s.core.transfers.analysis_storage_error() {
            return Err(error);
        }
        s.core
            .store
            .list_speed_analysis_jobs(&req)
            .map_err(|error| error.to_string())
    })
    .await
}

#[tauri::command]
pub async fn plan_wipe(state: State<'_, Shared>, source_id: String) -> CmdResult<WipePlan> {
    blocking(&state, move |s| {
        crate::wipe::plan_workspace_wipe(&s.core.store, s.core.resolver.as_ref(), &source_id)
    })
    .await
}

#[tauri::command]
pub async fn mark_source_manually_wiped(
    state: State<'_, Shared>,
    source_id: String,
) -> CmdResult<()> {
    blocking(&state, move |s| {
        s.core.mark_source_manually_wiped(&source_id)
    })
    .await
}

#[tauri::command]
pub async fn wipe(
    state: State<'_, Shared>,
    source_id: String,
    method: WipeMethod,
    verify_before_wipe: Option<bool>,
    bypass_backup_checks: Option<bool>,
) -> CmdResult<String> {
    blocking(&state, move |s| {
        s.core.start_workspace_wipe(
            &source_id,
            method,
            crate::wipe::WipeOptions {
                verify_before_wipe: verify_before_wipe.unwrap_or(true),
                bypass_backup_checks: bypass_backup_checks.unwrap_or(false),
            },
        )
    })
    .await
}
