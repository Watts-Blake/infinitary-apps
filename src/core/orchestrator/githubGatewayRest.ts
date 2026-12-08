import type { ApiDialect } from "../forge/api";

export type OpeningSource = {
  field: string;
  example?: string;
  parseBranch?: (value: string) => string | undefined;
};

/**
 * Each kind's own REST grammar the gateway reads: where a change is opened
 * and how it names its source; where a pipeline starts and which field of its answer is the run's number,
 * whether a retry answers with its run, which write sends a comment on a
 * change, and how a project is named by an id rather than its path.
 */
export const KIND_REST: Record<
  ApiDialect,
  {
    opensChange: string;
    opensFrom: OpeningSource;
    /** The call that rewrites a change's description: its path, method and the fields that carry it. */
    description: { path: RegExp; method: "PATCH" | "PUT"; fields: string[] };
    startsPipeline?: string;
    /** The field of a pipeline start's answer that is the run's number; `id` when absent. */
    startedRun?: string;
    retryNamesRun: boolean;
    /** A write that sends a comment, a reply or a review on a change, kept so its own words never wake it. */
    commentWrite?: RegExp;
    numberedProject?: { path: RegExp; hint: string };
  }
> = {
  github: {
    opensChange: "pulls",
    opensFrom: {
      field: "head",
      // Cross-repository heads carry an owner prefix; git branch names cannot contain a colon.
      parseBranch: (value) => /^(?:[^:]+:)?([^:]+)$/.exec(value)?.[1],
    },
    // GitHub's issues route is an alias for a pull request's description.
    description: { path: /^(?:pulls|issues)\/(\d+)$/, method: "PATCH", fields: ["body"] },
    retryNamesRun: false,
    commentWrite:
      /^(?:issues\/\d+\/comments|pulls\/\d+\/comments(?:\/\d+\/replies)?|pulls\/\d+\/reviews)$/,
  },
  gitlab: {
    opensChange: "merge_requests",
    opensFrom: { field: "source_branch" },
    // GitLab's issues are their own, never a merge request's description.
    description: { path: /^merge_requests\/(\d+)$/, method: "PUT", fields: ["description"] },
    startsPipeline: "pipeline",
    retryNamesRun: true,
    numberedProject: {
      path: /^\/projects\/\d+(?:\/|$)/,
      // i18n-exempt: served to the crewmate in the kept ask's answer
      hint: "name it by its URL-encoded path instead",
    },
  },
  bitbucket: {
    opensChange: "pullrequests",
    opensFrom: { field: "source.branch.name" },
    // Bitbucket keeps a pull request's description in `description` and its `summary`.
    description: {
      path: /^pullrequests\/(\d+)$/,
      method: "PUT",
      fields: ["description", "summary"],
    },
    // Bitbucket offers no rerun: a run is a new pipeline, numbered by its build number.
    startsPipeline: "pipelines",
    startedRun: "build_number",
    retryNamesRun: false,
    commentWrite: /^pullrequests\/\d+\/comments$/,
    numberedProject: {
      path: /^\/repositories\/(?:%7B|\{)/i,
      // i18n-exempt: served to the crewmate in the kept ask's answer
      hint: "name it by its workspace and repository slugs instead of an id in braces",
    },
  },
  // Data Center runs no pipelines of its own; its paths name their API first.
  "bitbucket-data-center": {
    opensChange: "api/pull-requests",
    opensFrom: { field: "fromRef.id", example: "refs/heads/tmp/source-check" },
    description: { path: /^api\/pull-requests\/(\d+)$/, method: "PUT", fields: ["description"] },
    retryNamesRun: false,
    commentWrite: /^api\/pull-requests\/\d+\/comments$/,
  },
};
