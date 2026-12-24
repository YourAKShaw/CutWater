// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The only GraphQL documents cutwater may send. Raw `gh api graphql` stays
 * refused: exec.ts accepts a call only if its body is one of these documents,
 * byte for byte, and its variables pass the document's own pin check.
 */

export interface GraphqlScope {
  pinnedRepo: string | null;
  projectIds: ReadonlySet<string>;
  projectFieldIds: ReadonlySet<string>;
}

interface Operation {
  write: boolean;
  document: string;
  /** Why these variables are out of bounds, or null when they are fine. */
  refuse(variables: Record<string, unknown>, scope: GraphqlScope): string | null;
}

const projectPinned: Operation["refuse"] = (variables, scope) =>
  typeof variables.id === "string" && scope.projectIds.has(variables.id)
    ? null
    : "the Project is not verified as the pinned owner's";

const repoPinned: Operation["refuse"] = (variables, scope) =>
  scope.pinnedRepo !== null &&
  `${String(variables.owner)}/${String(variables.name)}`.toLowerCase() ===
    scope.pinnedRepo.toLowerCase()
    ? null
    : `this run is pinned to ${scope.pinnedRepo ?? "no repository"}`;

export const GRAPHQL = {
  /** Fields with their data type; `gh project field-list` reports neither type nor color. */
  projectFields: {
    write: false,
    document:
      "query CutwaterProjectFields($id:ID!){node(id:$id){... on ProjectV2{fields(first:100){nodes{... on ProjectV2FieldCommon{id name dataType} ... on ProjectV2SingleSelectField{options{id name color description}}}}}}}",
    refuse: projectPinned,
  },
  /** One page of cards with labels and single-select values, for `cw status`. */
  boardItems: {
    write: false,
    document:
      "query CutwaterBoardItems($id:ID!,$after:String){node(id:$id){... on ProjectV2{items(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{id isArchived content{__typename ... on Issue{number title url state repository{nameWithOwner} labels(first:50){nodes{name}} assignees(first:20){nodes{login}}} ... on PullRequest{number title url state isDraft repository{nameWithOwner} labels(first:50){nodes{name}} assignees(first:20){nodes{login}}}} fieldValues(first:50){nodes{... on ProjectV2ItemFieldSingleSelectValue{optionId name field{... on ProjectV2SingleSelectField{id}}}}}}}}}}",
    refuse: projectPinned,
  },
  /** Replaces the whole option list, so every existing option must be sent with its id. */
  updateFieldOptions: {
    write: true,
    document:
      "mutation CutwaterFieldOptions($fieldId:ID!,$options:[ProjectV2SingleSelectFieldOptionInput!]!){updateProjectV2Field(input:{fieldId:$fieldId,singleSelectOptions:$options}){projectV2Field{... on ProjectV2SingleSelectField{id options{id name}}}}}",
    refuse: (variables, scope) =>
      typeof variables.fieldId === "string" && scope.projectFieldIds.has(variables.fieldId)
        ? null
        : "the field is not verified as part of the pinned owner's Project",
  },
  /** One issue or PR: its labels, state, board values, and the issues a PR closes. */
  threadItem: {
    write: false,
    document:
      "query CutwaterThreadItem($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){__typename ... on Issue{number url state labels(first:100){nodes{name}} projectItems(first:50,includeArchived:false){nodes{id project{id} fieldValues(first:50){nodes{... on ProjectV2ItemFieldSingleSelectValue{optionId name field{... on ProjectV2SingleSelectField{id}}}}}}}} ... on PullRequest{number url state isDraft labels(first:100){nodes{name}} projectItems(first:50,includeArchived:false){nodes{id project{id} fieldValues(first:50){nodes{... on ProjectV2ItemFieldSingleSelectValue{optionId name field{... on ProjectV2SingleSelectField{id}}}}}}} closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}}}}",
    refuse: repoPinned,
  },
} satisfies Record<string, Operation>;

export type GraphqlName = keyof typeof GRAPHQL;

/** The registered operation a request body names, with its variables; null if it is not one. */
export function operationOf(
  body: string | undefined,
): { name: GraphqlName; operation: Operation; variables: Record<string, unknown> } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? "");
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const { query, variables, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || variables === null || typeof variables !== "object")
    return null;
  for (const [name, operation] of Object.entries(GRAPHQL))
    if (operation.document === query)
      return {
        name: name as GraphqlName,
        operation,
        variables: variables as Record<string, unknown>,
      };
  return null;
}
