using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using System.Security.Claims;

namespace Blocks.FileService.Configs
{
    /// <summary>
    /// Authorization policies that separate user tokens from the KnowledgeHub worker's
    /// service token. User tokens keep exactly the access they had before; the service
    /// token is accepted only on original-file read and data delete.
    /// </summary>
    public static class FileAuthorizationPolicies
    {
        /// <summary>User JWT only (user audience, no service marker). Default policy.</summary>
        public const string UserOnly = "UserOnly";

        /// <summary>
        /// Any valid JWT. Used only as the class-level baseline on FileGrpcService (ANDed with each
        /// method's named policy) so an RPC that forgets its own attribute is never anonymous.
        /// Never use it alone on an endpoint.
        /// </summary>
        public const string AuthenticatedOnly = "AuthenticatedOnly";

        /// <summary>User JWT, or the KnowledgeHub worker token with <see cref="FilesReadScope"/>.</summary>
        public const string UserOrKnowledgeHubWorkerRead = "UserOrKnowledgeHubWorker.FilesRead";

        /// <summary>User JWT, or the KnowledgeHub worker token with <see cref="FilesDeleteScope"/>.</summary>
        public const string UserOrKnowledgeHubWorkerDelete = "UserOrKnowledgeHubWorker.FilesDelete";

        public const string KnowledgeHubWorkerClientId = "knowledgehub-worker";
        public const string FilesReadScope = "knowledgehub.files.read";
        public const string FilesDeleteScope = "knowledgehub.files.delete";

        public const string TokenUseClaim = "token_use";
        public const string ServiceTokenUse = "service";
        public const string ScopeClaim = "scope";
        public const string AudienceClaim = "aud";
        public const string NameClaim = "name";

        public static void AddFileAuthorizationPolicies(this IServiceCollection services, string userAudience, string? serviceAudience)
        {
            services.AddAuthorization(options =>
            {
                var userOnly = new AuthorizationPolicyBuilder(JwtBearerDefaults.AuthenticationScheme)
                    .RequireAuthenticatedUser()
                    .RequireAssertion(ctx => IsUserToken(ctx.User, userAudience))
                    .Build();

                options.AddPolicy(UserOnly, userOnly);
                options.AddPolicy(AuthenticatedOnly, new AuthorizationPolicyBuilder(JwtBearerDefaults.AuthenticationScheme)
                    .RequireAuthenticatedUser()
                    .Build());
                // Any [Authorize] without an explicit policy is user-only (fail closed).
                options.DefaultPolicy = userOnly;

                options.AddPolicy(UserOrKnowledgeHubWorkerRead, BuildUserOrWorker(userAudience, serviceAudience, FilesReadScope));
                options.AddPolicy(UserOrKnowledgeHubWorkerDelete, BuildUserOrWorker(userAudience, serviceAudience, FilesDeleteScope));
            });
        }

        private static AuthorizationPolicy BuildUserOrWorker(string userAudience, string? serviceAudience, string requiredScope)
        {
            return new AuthorizationPolicyBuilder(JwtBearerDefaults.AuthenticationScheme)
                .RequireAuthenticatedUser()
                .RequireAssertion(ctx =>
                    IsUserToken(ctx.User, userAudience) ||
                    IsKnowledgeHubWorkerToken(ctx.User, serviceAudience, requiredScope))
                .Build();
        }

        /// <summary>True when the principal carries the service-token marker, whatever else it holds.</summary>
        public static bool IsServiceToken(ClaimsPrincipal? user)
        {
            return user?.HasClaim(TokenUseClaim, ServiceTokenUse) == true;
        }

        private static bool IsUserToken(ClaimsPrincipal user, string userAudience)
        {
            return user.Identity?.IsAuthenticated == true &&
                   !user.HasClaim(c => c.Type == TokenUseClaim) &&
                   user.HasClaim(AudienceClaim, userAudience);
        }

        private static bool IsKnowledgeHubWorkerToken(ClaimsPrincipal user, string? serviceAudience, string requiredScope)
        {
            if (string.IsNullOrWhiteSpace(serviceAudience) ||
                user.Identity?.IsAuthenticated != true ||
                !IsServiceToken(user) ||
                !user.HasClaim(AudienceClaim, serviceAudience) ||
                !user.HasClaim(NameClaim, KnowledgeHubWorkerClientId))
            {
                return false;
            }

            return user.FindAll(ScopeClaim)
                .SelectMany(c => c.Value.Split(' ', StringSplitOptions.RemoveEmptyEntries))
                .Contains(requiredScope, StringComparer.Ordinal);
        }
    }
}
