import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import {
  DeleteWorkspaceResponse,
  HealthResponse,
  ModifyTestRequest,
  ModifyTestResponse,
  MutateDiffRequest,
  MutateDiffResponse,
  QuarantineEntry,
  QuarantineFileRequest,
  QuarantineListResponse,
  RunTestRequest,
  RunTestResponse,
  SendCodeDiffRequest,
  SendCodeDiffResponse,
  UnquarantineFileRequest,
  UnquarantineFileResponse,
  UploadTestRequest,
  UploadTestResponse,
  WorkspaceListResponse,
  WorkspaceSummary,
} from "../schema.ts";

export const HealthEndpoint = HttpApiEndpoint.get("health", "/health", {
  success: HealthResponse,
});

export const UploadTestEndpoint = HttpApiEndpoint.post(
  "uploadTest",
  "/v0/upload_test",
  {
    payload: UploadTestRequest,
    success: UploadTestResponse,
    error: [HttpApiError.BadRequest, HttpApiError.InternalServerError],
  },
);

export const ModifyTestEndpoint = HttpApiEndpoint.post(
  "modifyTest",
  "/v0/modify_test",
  {
    payload: ModifyTestRequest,
    success: ModifyTestResponse,
    error: [
      HttpApiError.BadRequest,
      HttpApiError.NotFound,
      HttpApiError.InternalServerError,
    ],
  },
);

export const RunTestEndpoint = HttpApiEndpoint.post(
  "runTest",
  "/v0/run_test",
  {
    payload: RunTestRequest,
    success: RunTestResponse,
    error: [
      HttpApiError.BadRequest,
      HttpApiError.NotFound,
      HttpApiError.InternalServerError,
    ],
  },
);

export const SendCodeDiffEndpoint = HttpApiEndpoint.post(
  "sendCodeDiff",
  "/v0/send_code_diff",
  {
    payload: SendCodeDiffRequest,
    success: SendCodeDiffResponse,
    error: [
      HttpApiError.BadRequest,
      HttpApiError.NotFound,
      HttpApiError.InternalServerError,
    ],
  },
);

export const MutateDiffEndpoint = HttpApiEndpoint.post(
  "mutateDiff",
  "/v0/mutate_diff",
  {
    payload: MutateDiffRequest,
    success: MutateDiffResponse,
    error: [
      HttpApiError.BadRequest,
      HttpApiError.NotFound,
      HttpApiError.InternalServerError,
    ],
  },
);

export const ListWorkspacesEndpoint = HttpApiEndpoint.get(
  "listWorkspaces",
  "/v0/workspaces",
  {
    success: WorkspaceListResponse,
  },
);

export const GetWorkspaceEndpoint = HttpApiEndpoint.get(
  "getWorkspace",
  "/v0/workspaces/:workspaceId",
  {
    params: Schema.Struct({ workspaceId: Schema.String }),
    success: WorkspaceSummary,
    error: HttpApiError.NotFound,
  },
);

export const DeleteWorkspaceEndpoint = HttpApiEndpoint.delete(
  "deleteWorkspace",
  "/v0/workspaces/:workspaceId",
  {
    params: Schema.Struct({ workspaceId: Schema.String }),
    success: DeleteWorkspaceResponse,
    error: HttpApiError.NotFound,
  },
);

export const ListQuarantineEndpoint = HttpApiEndpoint.get(
  "listQuarantine",
  "/v0/workspaces/:workspaceId/quarantine",
  {
    params: Schema.Struct({ workspaceId: Schema.String }),
    success: QuarantineListResponse,
    error: HttpApiError.NotFound,
  },
);

export const QuarantineFileEndpoint = HttpApiEndpoint.post(
  "quarantineFile",
  "/v0/workspaces/:workspaceId/quarantine",
  {
    params: Schema.Struct({ workspaceId: Schema.String }),
    payload: QuarantineFileRequest,
    success: QuarantineEntry,
    error: [
      HttpApiError.BadRequest,
      HttpApiError.Forbidden,
      HttpApiError.NotFound,
    ],
  },
);

export const UnquarantineFileEndpoint = HttpApiEndpoint.post(
  "unquarantineFile",
  "/v0/workspaces/:workspaceId/unquarantine",
  {
    params: Schema.Struct({ workspaceId: Schema.String }),
    payload: UnquarantineFileRequest,
    success: UnquarantineFileResponse,
    error: [HttpApiError.Forbidden, HttpApiError.NotFound],
  },
);

export class TestfafGroup extends HttpApiGroup.make("Testfaf")
  .add(HealthEndpoint)
  .add(UploadTestEndpoint)
  .add(ModifyTestEndpoint)
  .add(RunTestEndpoint)
  .add(SendCodeDiffEndpoint)
  .add(MutateDiffEndpoint)
  .add(ListWorkspacesEndpoint)
  .add(GetWorkspaceEndpoint)
  .add(DeleteWorkspaceEndpoint)
  .add(ListQuarantineEndpoint)
  .add(QuarantineFileEndpoint)
  .add(UnquarantineFileEndpoint) {}

export class TestfafApi extends HttpApi.make("TestfafApi").add(
  TestfafGroup,
) {}
