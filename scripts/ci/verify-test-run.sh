#!/usr/bin/env bash
# 发布闸门：等待指定 commit 在 main 上的 Test workflow 完成。
# 只有整体 conclusion=success 才返回 0；失败、取消、超时或找不到 run 都拒绝发布。
# 本地用法（在仓库内）：bash scripts/ci/verify-test-run.sh <commit-sha>
set -euo pipefail

if [[ $# -ne 1 ]]; then
	echo "用法：$0 <commit-sha>" >&2
	exit 2
fi

commit=$1
repo=${GITHUB_REPOSITORY:-}
if [[ -z "$repo" ]]; then
	repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
fi

workflow=${TEST_WORKFLOW_FILE:-test.yml}
timeout_seconds=${TEST_GATE_TIMEOUT_SECONDS:-2400}
run_grace_seconds=${TEST_GATE_RUN_GRACE_SECONDS:-600}
poll_seconds=${TEST_GATE_POLL_SECONDS:-20}

deadline=$((SECONDS + timeout_seconds))
query_failures=0
reported_missing=0
gh_error=$(mktemp)
trap 'rm -f "$gh_error"' EXIT

while (( SECONDS < deadline )); do
	if ! run=$(gh api --method GET "repos/$repo/actions/workflows/$workflow/runs" \
		-f head_sha="$commit" \
		-f event=push \
		-f branch=main \
		-f per_page=5 \
		--jq '
			(.workflow_runs | sort_by(.created_at) | last) as $run
			| if $run == null then empty
			  else [$run.id, $run.status, ($run.conclusion // ""), $run.html_url] | @tsv
			  end
		' 2>"$gh_error"); then
		query_failures=$((query_failures + 1))
		err=$(<"$gh_error")
		echo "::warning::查询 Test run 失败（连续第 ${query_failures} 次）：${err}" >&2
		if (( query_failures >= 10 )); then
			echo "::error::连续 10 次无法查询 Test workflow，无法确认测试通过，拒绝发布。" >&2
			exit 1
		fi
		sleep "$poll_seconds"
		continue
	fi
	query_failures=0

	if [[ -z "$run" ]]; then
		if (( SECONDS >= run_grace_seconds )); then
			echo "::error::${run_grace_seconds}s 内没有找到 ${commit} 在 main 上的 Test workflow run；无法确认测试通过，拒绝发布。" >&2
			exit 1
		fi
		if (( reported_missing == 0 )); then
			echo "尚未找到 ${commit} 的 Test run，最多等待 ${run_grace_seconds}s..."
			reported_missing=1
		fi
		sleep "$poll_seconds"
		continue
	fi

	IFS=$'\t' read -r run_id status conclusion url <<<"$run"
	echo "Test run ${run_id}: status=${status} conclusion=${conclusion:-pending} ${url}"

	if [[ "$status" == "completed" ]]; then
		if [[ "$conclusion" == "success" ]]; then
			echo "Test workflow 已通过：${url}"
			exit 0
		fi
		echo "::error::Test workflow 结论为 ${conclusion}，不是 success；阻止发布。${url}" >&2
		exit 1
	fi

	sleep "$poll_seconds"
done

echo "::error::等待 Test workflow 超过 ${timeout_seconds}s，拒绝发布。" >&2
exit 1
