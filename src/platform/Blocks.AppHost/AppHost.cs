var builder = DistributedApplication.CreateBuilder(args);

var fileService = builder.AddProject<Projects.Blocks_FileService>("FileService");

var systemService = builder
    .AddProject<Projects.Blocks_SystemService>("SystemService")
    .WithReference(fileService);

fileService.WithReference(systemService);
fileService.WithEnvironment("GrpcClients__SystemService", systemService.GetEndpoint("https"));

var catalogService = builder.AddProject<Projects.Blocks_CatalogService>("CatalogService")
    .WithReference(systemService)
    .WithReference(fileService);

var knowledgeHubGrpcCaFile = builder.AddParameter("knowledgehub-grpc-ca-file");

var knowledgeHub = builder.AddUvicornApp(
        "knowledgehubservice",
        "../../services/Blocks.KnowledgeHubService",
        "knowledgehub.main:app")
    .WithUv(args: ["sync", "--locked", "--python", "3.12.14", "--no-python-downloads"])
    .WithVirtualEnvironment(".venv", createIfNotExists: false)
    .WithEnvironment("KNOWLEDGEHUB_JWT_ISSUER", builder.AddParameter("knowledgehub-jwt-issuer"))
    .WithEnvironment("KNOWLEDGEHUB_JWT_AUDIENCE", builder.AddParameter("knowledgehub-jwt-audience"))
    .WithEnvironment("KNOWLEDGEHUB_SYSTEM_GRPC_URL", systemService.GetEndpoint("https"))
    .WithEnvironment("KNOWLEDGEHUB_SYSTEM_GRPC_CA_FILE", knowledgeHubGrpcCaFile)
    .WithEnvironment("KNOWLEDGEHUB_PERMISSION_TIMEOUT_SECONDS", "3.0")
    .WithReference(fileService)
    .WithEnvironment("KNOWLEDGEHUB_FILE_GRPC_URL", fileService.GetEndpoint("https"))
    .WithEnvironment("KNOWLEDGEHUB_FILE_GRPC_CA_FILE", knowledgeHubGrpcCaFile);

// KnowledgeHub worker service identity (P04 T0).
// The worker gets only its client id + secret; SystemService gets only the secret's SHA-256 hash.
// No JWT signing key, issuer key or user audience is passed to the worker.
var serviceTokenAudience = builder.AddParameter("jwt-service-audience");
var knowledgeHubWorkerClientSecret = builder.AddParameter("knowledgehub-worker-client-secret", secret: true);
var knowledgeHubWorkerClientSecretSha256 = builder.AddParameter("knowledgehub-worker-client-secret-sha256", secret: true);

systemService
    .WithEnvironment("Jwt__ServiceAudience", serviceTokenAudience)
    .WithEnvironment("ServiceClients__KnowledgeHubWorker__SecretSha256", knowledgeHubWorkerClientSecretSha256);
fileService.WithEnvironment("Jwt__ServiceAudience", serviceTokenAudience);

// Background worker: Python module, no HTTP endpoint, no Gateway route.
// TODO(P04): remove WithExplicitStart() once the Developer adds the knowledgehub.worker module.
builder.AddPythonModule(
        "knowledgehubworker",
        "../../services/Blocks.KnowledgeHubService",
        "knowledgehub.worker")
    .WithUv(args: ["sync", "--locked", "--python", "3.12.14", "--no-python-downloads"])
    .WithVirtualEnvironment(".venv", createIfNotExists: false)
    .WithReference(systemService)
    .WithEnvironment("KNOWLEDGEHUB_SYSTEM_GRPC_URL", systemService.GetEndpoint("https"))
    .WithEnvironment("KNOWLEDGEHUB_SYSTEM_GRPC_CA_FILE", knowledgeHubGrpcCaFile)
    .WithReference(fileService)
    .WithEnvironment("KNOWLEDGEHUB_FILE_GRPC_URL", fileService.GetEndpoint("https"))
    .WithEnvironment("KNOWLEDGEHUB_FILE_GRPC_CA_FILE", knowledgeHubGrpcCaFile)
    .WithEnvironment("KNOWLEDGEHUB_WORKER_CLIENT_ID", "knowledgehub-worker")
    .WithEnvironment("KNOWLEDGEHUB_WORKER_CLIENT_SECRET", knowledgeHubWorkerClientSecret)
    .WithExplicitStart();

var gateway = builder.AddProject<Projects.Blocks_ApiGateway>("ApiGateway")
    .WithReference(systemService)
    .WithReference(catalogService)
    .WithReference(fileService)
    .WithReference(knowledgeHub)
    .WithEnvironment("ReverseProxy__Clusters__knowledgehub-cluster__Destinations__destination1__Address", knowledgeHub.GetEndpoint("http"));

builder.AddJavaScriptApp("Web", "../../apps/Blocks.Web", "dev")
    .WithReference(gateway)
    .WithHttpEndpoint(env: "VITE_DEV_PORT", port: 5173)
    .WithExternalHttpEndpoints();

builder.Build().Run();
