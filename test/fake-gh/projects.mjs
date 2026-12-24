// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

// GitHub Projects (V2) for the fake gh (#12). Output shapes and error strings
// mirror the spike's recordings in samples/projects/ (gh 2.100.0, #6); the
// behaviour notes cite skills/cutwater/references/gh-commands.md#projects-v2.
// Anything the spike did not record fails loudly (exit 2) rather than guess.

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = (stderr, code = 1) => ({ code, stdout: "", stderr: `${stderr}\n` });
const json = (value) => ok(`${JSON.stringify(value)}\n`);

function flag(args, name) {
  const attached = args.find((arg) => arg.startsWith(`${name}=`));
  if (attached !== undefined) return attached.slice(name.length + 1);
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? null);
}

// samples/projects/fields.json: a new Project has these 13 built-in fields.
const BUILT_IN_FIELDS = [
  "Title",
  "Assignees",
  "Status",
  "Labels",
  "Linked pull requests",
  "Milestone",
  "Repository",
  "Reviewers",
  "Parent issue",
  "Sub-issues progress",
  "Created",
  "Updated",
  "Closed",
];
const STATUS_OPTIONS = ["Todo", "In Progress", "Done"];
const DATA_TYPES = ["TEXT", "SINGLE_SELECT", "DATE", "NUMBER"];
const READS = new Set(["list", "view", "field-list", "item-list"]);
const WRITES = new Set(["create", "link", "field-create", "item-add", "item-edit"]);

function nextNodeId(state, prefix) {
  return `${prefix}_fake${state.nextId++}`;
}

function optionId(state) {
  return (state.nextId++).toString(16).padStart(8, "0");
}

function newField(state, name, dataType, options = []) {
  const select = dataType === "SINGLE_SELECT";
  return {
    id: nextNodeId(state, select ? "PVTSSF" : "PVTF"),
    name,
    dataType,
    options: options.map((option) => ({ id: optionId(state), name: option })),
  };
}

/** The login `--owner` names; `@me` is the current user. */
function ownerOf(state, args) {
  const owner = flag(args, "--owner");
  return owner === null || owner === "@me" ? state.login : owner;
}

function isOrg(state, owner) {
  return (state.orgs ?? []).includes(owner);
}

function projectsOf(state, owner) {
  state.projects ??= {};
  state.projects[owner] ??= [];
  return state.projects[owner];
}

function notFound(state, owner, number) {
  // samples/projects/err-view-not-found.txt (user); organisations by analogy.
  const scope = isOrg(state, owner) ? "organization" : "user";
  return fail(
    `GraphQL: Could not resolve to a ProjectV2 with the number ${number}. (${scope}.projectV2)`,
  );
}

function findProject(state, args) {
  const owner = ownerOf(state, args);
  const number = Number(args[2]);
  const project = projectsOf(state, owner).find((p) => p.number === number);
  return project ? { owner, project } : { owner, error: notFound(state, owner, args[2]) };
}

/** samples/projects/view.json and create.json. */
function projectJson(state, owner, project) {
  const org = isOrg(state, owner);
  return {
    closed: project.closed,
    fields: { totalCount: project.fields.length },
    id: project.id,
    items: { totalCount: project.items.length },
    number: project.number,
    owner: { login: owner, type: org ? "Organization" : "User" },
    public: project.public ?? false,
    readme: project.readme ?? "",
    shortDescription: project.shortDescription ?? "",
    title: project.title,
    url: `https://github.com/${org ? "orgs" : "users"}/${owner}/projects/${project.number}`,
  };
}

/** samples/projects/fields.json, fc_SS.json and fc_TEXT.json. */
function fieldJson(field) {
  return field.dataType === "SINGLE_SELECT"
    ? { id: field.id, name: field.name, options: field.options, type: "ProjectV2SingleSelectField" }
    : { id: field.id, name: field.name, type: "ProjectV2Field" };
}

const CONTENT_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)$/;

/** The issue or pull request a content URL names, or null. */
function content(state, url) {
  const match = CONTENT_URL.exec(url ?? "");
  const repo = match ? state.repos[match[1]] : undefined;
  if (!match || !repo) return null;
  const isPull = match[2] === "pull";
  const record = (isPull ? repo.pulls : repo.issues).find((r) => r.number === Number(match[3]));
  if (!record) return null;
  return { repo: match[1], type: isPull ? "PullRequest" : "Issue", record };
}

/** samples/projects/add.json: item-add and item-edit print the item like this. */
function itemJson(state, item) {
  const found = content(state, item.contentUrl);
  const body = found?.record.body;
  return {
    id: item.id,
    title: found?.record.title ?? "",
    type: found?.type ?? "Issue",
    url: item.contentUrl,
    ...(typeof body === "string" && body !== "" ? { body } : {}),
  };
}

/** gh names a field's key in item-list by lower-camel-casing the field name. */
function fieldKey(name) {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  return words
    .map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
    .join("");
}

const names = (list) =>
  (list ?? []).map((entry) => (typeof entry === "string" ? entry : (entry?.name ?? entry?.login)));

/** samples/projects/items.json. Only fields with a value add a key. */
function itemListEntry(state, project, item) {
  const found = content(state, item.contentUrl);
  const record = found?.record ?? {};
  const entry = {
    assignees: names(record.assignees),
    content: {
      number: record.number,
      repository: found?.repo,
      title: record.title ?? "",
      type: found?.type ?? "Issue",
      url: item.contentUrl,
    },
    id: item.id,
    labels: names(record.labels),
    repository: found ? `https://github.com/${found.repo}` : undefined,
    title: record.title ?? "",
  };
  if (record.milestone) entry.milestone = record.milestone;
  for (const [fieldId, value] of Object.entries(item.fieldValues)) {
    const field = project.fields.find((f) => f.id === fieldId);
    if (!field) continue;
    entry[fieldKey(field.name)] =
      field.dataType === "SINGLE_SELECT" ? field.options.find((o) => o.id === value)?.name : value;
  }
  return entry;
}

function limitOf(args) {
  const limit = flag(args, "--limit") ?? flag(args, "-L");
  return limit === null ? 30 : Number(limit);
}

function listOutput(args, key, entries, totalCount) {
  if (flag(args, "--format") === "json")
    return json({ [key]: entries.slice(0, limitOf(args)), totalCount });
  // Without --format json gh prints a table; only the exit code is relied on.
  return ok(entries.map((e) => `${e.number ?? e.id}\t${e.title ?? e.name}`).join("\n") + "\n");
}

/**
 * samples/projects/err-missing-scope.txt: a read without `read:project`. A
 * write with only `read:project` names `project` the same way (gh checks
 * scopes before the call). `scopes: null` is a fine-grained token: allowed.
 */
function scopeError(state, write) {
  if (state.scopes === null) return null;
  const has = (scope) => state.scopes.includes(scope);
  const missing = has("project")
    ? null
    : write
      ? "project"
      : has("read:project")
        ? null
        : "read:project";
  return missing === null
    ? null
    : fail(
        `error: your authentication token is missing required scopes [${missing}]\nTo request it, run:  gh auth refresh -s ${missing}`,
      );
}

/** Handle one `gh project …` call. */
export function handleProject(state, args) {
  const sub = args[1] ?? "";
  if (!READS.has(sub) && !WRITES.has(sub))
    return fail(`fake gh: unsupported command gh ${args.join(" ")}`, 2);

  const denied = scopeError(state, WRITES.has(sub));
  if (denied) return denied;

  if (sub === "list") {
    const owner = ownerOf(state, args);
    const open = projectsOf(state, owner).filter((p) => args.includes("--closed") || !p.closed);
    const all = open.map((p) => projectJson(state, owner, p));
    return listOutput(args, "projects", all, all.length);
  }

  if (sub === "create") {
    // Not idempotent: a repeat create with the same title makes a new Project.
    const owner = ownerOf(state, args);
    const list = projectsOf(state, owner);
    const fields = BUILT_IN_FIELDS.map((name) =>
      name === "Status"
        ? newField(state, name, "SINGLE_SELECT", STATUS_OPTIONS)
        : newField(state, name, "TEXT"),
    );
    const project = {
      number: list.reduce((max, p) => Math.max(max, p.number), 0) + 1,
      id: nextNodeId(state, "PVT"),
      title: flag(args, "--title") ?? "",
      closed: false,
      linkedRepos: [],
      fields,
      items: [],
    };
    list.push(project);
    return json(projectJson(state, owner, project));
  }

  if (sub === "item-edit") {
    // Only the id mode: CutWater never edits by name (#8).
    const itemId = flag(args, "--id");
    const projectId = flag(args, "--project-id");
    const fieldId = flag(args, "--field-id");
    if (itemId === null || projectId === null || fieldId === null)
      return fail(`fake gh: unsupported command gh ${args.join(" ")}`, 2);
    const project = Object.values(state.projects ?? {})
      .flat()
      .find((p) => p.id === projectId);
    const item = project?.items.find((i) => i.id === itemId);
    const field = project?.fields.find((f) => f.id === fieldId);
    if (!project || !item || !field)
      return fail(
        `GraphQL: Could not resolve to a node with the global id of '${!project ? projectId : !item ? itemId : fieldId}'. (updateProjectV2ItemFieldValue)`,
      );
    if (args.includes("--clear"))
      item.fieldValues = Object.fromEntries(
        Object.entries(item.fieldValues).filter(([id]) => id !== fieldId),
      );
    else if (flag(args, "--single-select-option-id") !== null) {
      const option = flag(args, "--single-select-option-id");
      // samples/projects/err-item-bad-option.txt
      if (!field.options.some((o) => o.id === option))
        return fail(
          "GraphQL: The single select option Id does not belong to the field (updateProjectV2ItemFieldValue)",
        );
      item.fieldValues[fieldId] = option;
    } else {
      const value = flag(args, "--text") ?? flag(args, "--number") ?? flag(args, "--date");
      if (value === null) return fail(`fake gh: unsupported command gh ${args.join(" ")}`, 2);
      item.fieldValues[fieldId] = flag(args, "--number") !== null ? Number(value) : value;
    }
    return json(itemJson(state, item));
  }

  const { owner, project, error } = findProject(state, args);
  if (error) return error;

  if (sub === "view") return json(projectJson(state, owner, project));

  if (sub === "link") {
    // A repeat link exits 0 silently (spike).
    const repo = flag(args, "--repo") ?? flag(args, "-R");
    if (!state.repos[repo])
      return fail(
        `GraphQL: Could not resolve to a Repository with the name '${repo}'. (repository)`,
      );
    if (!project.linkedRepos.includes(repo)) project.linkedRepos.push(repo);
    return ok();
  }

  if (sub === "field-list") {
    const all = project.fields.map(fieldJson);
    return listOutput(args, "fields", all, all.length);
  }

  if (sub === "field-create") {
    const dataType = flag(args, "--data-type") ?? "";
    // samples/projects/err-field-iteration.txt: the flag rejects anything else.
    if (!DATA_TYPES.includes(dataType))
      return fail(
        `invalid argument "${dataType}" for "--data-type" flag: valid values are {TEXT|SINGLE_SELECT|DATE|NUMBER}`,
      );
    const name = flag(args, "--name") ?? "";
    // samples/projects/err-field-duplicate.txt: not idempotent.
    if (project.fields.some((f) => f.name.toLowerCase() === name.toLowerCase()))
      return fail("GraphQL: Name has already been taken (createProjectV2Field)");
    const options =
      dataType === "SINGLE_SELECT"
        ? (flag(args, "--single-select-options") ?? "").split(",").filter(Boolean)
        : [];
    const field = newField(state, name, dataType, options);
    project.fields.push(field);
    return json(fieldJson(field));
  }

  if (sub === "item-add") {
    const url = flag(args, "--url");
    // samples/projects/err-item-not-found.txt
    if (!content(state, url)) return fail("resource not found, please check the URL");
    // Idempotent: a repeat add returns the same item.
    let item = project.items.find((i) => i.contentUrl === url);
    if (!item) {
      item = { id: nextNodeId(state, "PVTI"), contentUrl: url, fieldValues: {} };
      project.items.push(item);
    }
    return json(itemJson(state, item));
  }

  // item-list
  const all = project.items.map((item) => itemListEntry(state, project, item));
  return listOutput(args, "items", all, all.length);
}

/** GraphQL documents of src/lib/graphql.ts, recognised by operation name. */
export function handleGraphql(state, input) {
  const { query, variables } = JSON.parse(input);
  const name = /^(?:query|mutation) (\w+)/.exec(query)?.[1];
  const all = Object.values(state.projects ?? {}).flat();
  const denied = scopeError(state, name === "CutwaterFieldOptions");
  if (denied && name !== undefined) return denied;
  if (name === "CutwaterProjectFields") {
    const project = all.find((p) => p.id === variables.id);
    if (!project) return missingNode(variables.id);
    const nodes = project.fields.map(({ id, name, dataType, options }) => ({
      id,
      name,
      dataType,
      ...(dataType === "SINGLE_SELECT" ? { options: options.map(fullOption) } : {}),
    }));
    return json({ data: { node: { fields: { nodes } } } });
  }
  if (name === "CutwaterFieldOptions") {
    const project = all.find((p) => p.fields.some((f) => f.id === variables.fieldId));
    const field = project?.fields.find((f) => f.id === variables.fieldId);
    if (!project || !field) return missingNode(variables.fieldId);
    // The list is replaced: an option sent without its id is a new one, and
    // items set to an option that is gone lose their value (#6 spike).
    field.options = variables.options.map((o) => ({ ...o, id: o.id ?? optionId(state) }));
    const kept = new Set(field.options.map((o) => o.id));
    for (const item of project.items)
      item.fieldValues = Object.fromEntries(
        Object.entries(item.fieldValues).filter(
          ([id, value]) => id !== field.id || kept.has(value),
        ),
      );
    return json({
      data: { updateProjectV2Field: { projectV2Field: { id: field.id, options: field.options } } },
    });
  }
  if (name === "CutwaterBoardItems") {
    const project = all.find((p) => p.id === variables.id);
    if (!project) return missingNode(variables.id);
    const start = Number(variables.after ?? 0);
    const end = start + 100;
    const nodes = project.items.slice(start, end).map((item) => {
      const found = content(state, item.contentUrl);
      const { title, url, assignees } = found?.record ?? {};
      const node =
        found && threadNode(state, found.record, found.type === "PullRequest", found.repo);
      return {
        id: item.id,
        isArchived: false,
        content: node && {
          ...{ __typename: node.__typename, number: node.number, state: node.state, title, url },
          repository: { nameWithOwner: found.repo },
          labels: node.labels,
          assignees: { nodes: assignees ?? [] },
        },
        fieldValues: { nodes: selectValues(project, item.fieldValues) },
      };
    });
    const pageInfo = { hasNextPage: end < project.items.length, endCursor: String(end) };
    return json({
      data: { node: { items: { totalCount: project.items.length, pageInfo, nodes } } },
    });
  }
  if (name === "CutwaterThreadItem") {
    const repo = state.repos[`${variables.owner}/${variables.name}`];
    const isPull = repo?.pulls.some((p) => p.number === variables.number);
    const record = (isPull ? repo.pulls : (repo?.issues ?? [])).find(
      (r) => r.number === variables.number,
    );
    if (!record) return json({ data: { repository: { issueOrPullRequest: null } } });
    return json({
      data: {
        repository: {
          issueOrPullRequest: threadNode(
            state,
            record,
            isPull,
            `${variables.owner}/${variables.name}`,
          ),
        },
      },
    });
  }
  return fail(`fake gh: unsupported GraphQL operation ${name}`, 2);
}

function threadNode(state, record, isPull, repoName) {
  const url = `https://github.com/${repoName}/${isPull ? "pull" : "issues"}/${record.number}`;
  const items = Object.values(state.projects ?? {})
    .flat()
    .flatMap((project) =>
      project.items.filter((item) => item.contentUrl === url).map((item) => ({ ...item, project })),
    );
  return {
    __typename: isPull ? "PullRequest" : "Issue",
    number: record.number,
    url,
    state: (record.state ?? "open").toUpperCase(),
    ...(isPull ? { isDraft: record.isDraft === true } : {}),
    labels: { nodes: record.labels ?? [] },
    projectItems: {
      nodes: items.map(({ id, project, fieldValues }) => ({
        id,
        project: { id: project.id },
        fieldValues: { nodes: selectValues(project, fieldValues) },
      })),
    },
    ...(isPull
      ? {
          closingIssuesReferences: {
            nodes: (record.closes ?? []).map((number) => ({
              number,
              repository: { nameWithOwner: repoName },
            })),
          },
        }
      : {}),
  };
}

const selectValues = (project, values) =>
  Object.entries(values).flatMap(([fieldId, optionId]) => {
    const option = project.fields
      .find((f) => f.id === fieldId)
      ?.options.find((o) => o.id === optionId);
    return option ? [{ optionId, name: option.name, field: { id: fieldId } }] : [{}];
  });

const fullOption = (o) => ({ color: "GRAY", description: "", ...o });
const missingNode = (id) => fail(`gh: Could not resolve to a node with the global id of '${id}'`);
