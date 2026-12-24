import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import {
  DeleteWorkspaceResponse,
  FlakeStatusRequest,
  FlakeStatusResponse,
  HealthResponse,
  ModifyTestRequest,
  ModifyTestResponse,
  MutateDiffRequest,
  MutateDiffResponse,
  ProposeQuarantineRequest,
  ProposeQuarantineResponse,
  RunTestRequest,
  RunTestResponse,
  SendCodeDiffRequest,
  SendCodeDiffResponse,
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

export const FlakeStatusEndpoint = HttpApiEndpoint.post(
  "flakeStatus",
  "/v0/flake_status",
  {
    payload: FlakeStatusRequest,
    success: FlakeStatusResponse,
    error: [HttpApiError.BadRequest, HttpApiError.NotFound],
  },
);

export const ProposeQuarantineEndpoint = HttpApiEndpoint.post(
  "proposeQuarantine",
  "/v0/propose_quarantine",
  {
    payload: ProposeQuarantineRequest,
    success: ProposeQuarantineResponse,
    error: [HttpApiError.BadRequest, HttpApiError.NotFound],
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

export class TestfafGroup extends HttpApiGroup.make("Testfaf")
  .add(HealthEndpoint)
  .add(UploadTestEndpoint)
  .add(ModifyTestEndpoint)
  .add(RunTestEndpoint)
  .add(SendCodeDiffEndpoint)
  .add(MutateDiffEndpoint)
  .add(FlakeStatusEndpoint)
  .add(ProposeQuarantineEndpoint)
  .add(ListWorkspacesEndpoint)
  .add(GetWorkspaceEndpoint)
  .add(DeleteWorkspaceEndpoint) {}

export class TestfafApi extends HttpApi.make("TestfafApi").add(
  TestfafGroup,
) {}
