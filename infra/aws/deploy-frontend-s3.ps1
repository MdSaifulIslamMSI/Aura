param(
    [string]$AwsRegion = "ap-south-1",
    [string]$AwsProfile = "",
    [string]$BucketName = "",
    [string]$BackendOrigin = "",
    [string]$DistributionId = "",
    [string]$PublicUrl = "",
    [string]$DistDir = "app/dist",
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"

function Require-Command {
    param([string]$Name)

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "Required command '$Name' was not found on PATH."
    }
}

function Trim-TrailingSlash {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) {
        return ""
    }

    return $Value.Trim().TrimEnd("/")
}

Require-Command -Name "aws"
Require-Command -Name "bun"
Require-Command -Name "bun"

if (-not [string]::IsNullOrWhiteSpace($AwsProfile)) {
    $env:AWS_PROFILE = $AwsProfile.Trim()
}

$accountId = aws sts get-caller-identity --query "Account" --output text
if ([string]::IsNullOrWhiteSpace($accountId) -or $accountId -eq "None") {
    throw "Could not resolve AWS account id."
}

$resolvedBucketName = if ([string]::IsNullOrWhiteSpace($BucketName)) {
    "aura-frontend-$accountId-$AwsRegion"
} else {
    $BucketName.Trim()
}

$resolvedBackendOrigin = if ([string]::IsNullOrWhiteSpace($BackendOrigin)) {
    bun ./app/scripts/print_hosted_backend_origin.mjs
} else {
    $BackendOrigin
}
$resolvedBackendOrigin = Trim-TrailingSlash -Value $resolvedBackendOrigin

if (-not ($resolvedBackendOrigin -match '^https://')) {
    throw "Backend origin must be an absolute HTTPS URL. Received '$resolvedBackendOrigin'."
}
if ($resolvedBackendOrigin -match '\.sslip\.io(?::\d+)?/?$') {
    throw "Backend origin must be a durable production edge hostname, not a temporary sslip.io host. Received '$resolvedBackendOrigin'."
}

if (-not $SkipBuild) {
    $env:VITE_DEPLOY_TARGET = "multi-host"
    $env:VITE_API_URL = "$resolvedBackendOrigin/api"
    $env:VITE_RELEASE_CHANNEL = "production"
    $env:VITE_RELEASE_SOURCE = "local-aws-s3"
    $env:VITE_RELEASE_TIME = [DateTimeOffset]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")

    bun install --frozen-lockfile --cwd app
    bun run --cwd app build
}

$resolvedDistDir = Resolve-Path -LiteralPath $DistDir

aws s3 sync "$resolvedDistDir" "s3://$resolvedBucketName" `
    --region $AwsRegion `
    --exclude "*.map" `
    --delete `
    --cache-control "public,max-age=300" | Out-Null

$assetsDir = Join-Path $resolvedDistDir "assets"
if (Test-Path -LiteralPath $assetsDir) {
    aws s3 sync "$assetsDir" "s3://$resolvedBucketName/assets" `
        --region $AwsRegion `
        --exclude "*.map" `
        --delete `
        --cache-control "public,max-age=31536000,immutable" | Out-Null
}

$indexPath = Join-Path $resolvedDistDir "index.html"
aws s3 cp "$indexPath" "s3://$resolvedBucketName/index.html" `
    --region $AwsRegion `
    --cache-control "no-cache,no-store,must-revalidate" `
    --content-type "text/html" | Out-Null

$resolvedPublicUrl = Trim-TrailingSlash -Value $PublicUrl
if (-not [string]::IsNullOrWhiteSpace($DistributionId)) {
    aws cloudfront create-invalidation `
        --distribution-id $DistributionId `
        --paths "/*" | Out-Null

    if ([string]::IsNullOrWhiteSpace($resolvedPublicUrl)) {
        $distributionDomain = aws cloudfront get-distribution `
            --id $DistributionId `
            --query "Distribution.DomainName" `
            --output text
        $resolvedPublicUrl = "https://$distributionDomain"
    }
}

$websiteUrl = if ([string]::IsNullOrWhiteSpace($resolvedPublicUrl)) {
    "http://$resolvedBucketName.s3-website.$AwsRegion.amazonaws.com"
} else {
    $resolvedPublicUrl
}

Write-Host "AWS frontend deployed."
Write-Host "Bucket: $resolvedBucketName"
if (-not [string]::IsNullOrWhiteSpace($DistributionId)) {
    Write-Host "CloudFront distribution: $DistributionId"
}
Write-Host "Public URL: $websiteUrl"
Write-Host "Backend origin baked into build: $resolvedBackendOrigin"
