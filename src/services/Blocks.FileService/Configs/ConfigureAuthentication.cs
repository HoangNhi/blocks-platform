using Blocks.Shared.DTOs.Base;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;
using Newtonsoft.Json;
using System.Text;

namespace Blocks.FileService.Configs
{
    public static class ConfigureAuthentication
    {
        private const string ServiceAuthorizationHeader = "x-service-authorization";

        private static bool IsGrpcRequest(HttpContext httpContext)
        {
            return httpContext.Request.ContentType?.StartsWith("application/grpc", StringComparison.OrdinalIgnoreCase) == true;
        }

        private static string? ExtractTokenFromHeader(string authHeader)
        {
            if (string.IsNullOrWhiteSpace(authHeader))
            {
                return null;
            }

            const string bearerPrefix = "Bearer ";
            return authHeader.StartsWith(bearerPrefix, StringComparison.OrdinalIgnoreCase)
                ? authHeader.Substring(bearerPrefix.Length).Trim()
                : authHeader.Trim();
        }

        public static void ExecuteConfigAuthentication(this WebApplicationBuilder builder)
        {
            var jwtIssuer = builder.Configuration["Jwt:Issuer"];
            var jwtAudience = builder.Configuration["Jwt:Audience"];
            var jwtKey = builder.Configuration["Jwt:Key"];

            if (string.IsNullOrWhiteSpace(jwtIssuer) ||
                string.IsNullOrWhiteSpace(jwtAudience) ||
                string.IsNullOrWhiteSpace(jwtKey))
            {
                throw new InvalidOperationException(
                    "FileService requires configured Jwt:Issuer, Jwt:Audience, and Jwt:Key.");
            }

            // Optional internal audience for service tokens (KnowledgeHub worker). When absent,
            // only user tokens are accepted, exactly as before.
            var jwtServiceAudience = builder.Configuration["Jwt:ServiceAudience"];
            if (string.IsNullOrWhiteSpace(jwtServiceAudience))
            {
                jwtServiceAudience = null;
            }
            else if (string.Equals(jwtServiceAudience, jwtAudience, StringComparison.Ordinal))
            {
                throw new InvalidOperationException(
                    "FileService Jwt:ServiceAudience must differ from Jwt:Audience.");
            }

            var validAudiences = jwtServiceAudience == null
                ? new[] { jwtAudience }
                : new[] { jwtAudience, jwtServiceAudience };

            builder.Services.AddFileAuthorizationPolicies(jwtAudience, jwtServiceAudience);

            builder.Services
                .AddAuthentication(options =>
                {
                    options.DefaultAuthenticateScheme = JwtBearerDefaults.AuthenticationScheme;
                    options.DefaultChallengeScheme = JwtBearerDefaults.AuthenticationScheme;
                })
                .AddJwtBearer(options =>
                {
                    options.MapInboundClaims = false;
                    options.TokenValidationParameters = new TokenValidationParameters
                    {
                        ValidateIssuer = true,
                        ValidateAudience = true,
                        ValidateIssuerSigningKey = true,
                        ValidIssuer = jwtIssuer,
                        ValidAudiences = validAudiences,
                        IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwtKey)),
                        NameClaimType = "unique_name",
                        ClockSkew = TimeSpan.Zero
                    };

                    options.Events = new JwtBearerEvents
                    {
                        OnMessageReceived = context =>
                        {
                            if (IsGrpcRequest(context.HttpContext)
                                && string.IsNullOrEmpty(context.Token)
                                && context.HttpContext.Request.Headers.TryGetValue(ServiceAuthorizationHeader, out var authHeader))
                            {
                                context.Token = ExtractTokenFromHeader(authHeader.ToString());
                            }

                            return Task.CompletedTask;
                        },

                        OnChallenge = async context =>
                        {
                            if (IsGrpcRequest(context.HttpContext))
                            {
                                return;
                            }

                            context.HandleResponse();

                            context.Response.StatusCode = StatusCodes.Status200OK;
                            context.Response.ContentType = "application/json";

                            var response = new BaseResponse(false, 401, "Xác thực không thành công: token không hợp lệ hoặc bị thiếu");
                            var json = JsonConvert.SerializeObject(response);

                            await context.Response.WriteAsync(json);
                        },

                        OnForbidden = async context =>
                        {
                            if (IsGrpcRequest(context.HttpContext))
                            {
                                return;
                            }

                            context.Response.StatusCode = StatusCodes.Status200OK;
                            context.Response.ContentType = "application/json";

                            var response = new BaseResponse(false, 403, "Bạn không có quyền truy cập");
                            var json = JsonConvert.SerializeObject(response);

                            await context.Response.WriteAsync(json);
                        }
                    };
                });
        }
    }
}
