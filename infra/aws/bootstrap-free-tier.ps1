param(
    [string]$StackPrefix = "aura",
    [string]$AwsRegion = "ap-south-1",
    [string]$InstanceType = "t4g.xlarge",
    [string]$ParameterStorePathPrefix = "/aura/prod",
    [string]$FrontendOrigin = "https://dip82eloip5zb.cloudfront.net",
    [string]$SecondaryFrontendOrigin = "https://aurapilot.netlify.app",
    [string]$AwsFrontendOrigin = "",
    [string]$DeployBucketName = "aura-backend-deployments",
    [string]$MediaBucketName = "aura-review-media",
    [string]$InstanceTagName = "aura-backend",
    [string]$AllowedIpv4Cidr = "0.0.0.0/0",
    [string]$SubnetId = "",
    [string]$VpcId = "",
    [int]$RootVolumeSizeGiB = 32,
    [string]$FieldEncryptionKmsKeyArn = ""
)

$ErrorActionPreference = "Stop"

function Require-Command {
    param([string]$Name)

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "Required command '$Name' was not found on PATH."
    }
}

function Invoke-AwsChecked {
    & $script:AwsCliPath @args
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
        throw "AWS CLI command failed with exit code $exitCode."
    }
}

function Ensure-Bucket {
    param([string]$BucketName, [string]$Region)

    try {
        aws s3api head-bucket --bucket $BucketName 2>$null | Out-Null
        return
    } catch {
    }

    if ($Region -eq "us-east-1") {
        aws s3api create-bucket --bucket $BucketName | Out-Null
        return
    }

    aws s3api create-bucket `
        --bucket $BucketName `
        --region $Region `
        --create-bucket-configuration "LocationConstraint=$Region" | Out-Null
}

function Configure-BucketDefaults {
    param(
        [string]$BucketName,
        [string]$StackName,
        [string]$Purpose,
        [string]$LifecycleConfigurationJson = "",
        [string]$Region,
        [string]$ExpectedBucketOwner
    )

    & node (Join-Path $PSScriptRoot "../../scripts/security/enforce-s3-https.mjs") `
        --apply --region $Region --bucket $BucketName --expected-bucket-owner $ExpectedBucketOwner
    if ($LASTEXITCODE -ne 0) {
        throw "HTTPS-only bucket policy maintenance failed for '$BucketName'."
    }

    $encryptionConfiguration = @{
        Rules = @(
            @{
                ApplyServerSideEncryptionByDefault = @{
                    SSEAlgorithm = "AES256"
                }
            }
        )
    } | ConvertTo-Json -Depth 6 -Compress
    $encryptionFile = Join-Path $env:TEMP "$BucketName-encryption.json"
    $encryptionConfiguration | Set-Content -LiteralPath $encryptionFile -Encoding ascii

    $taggingConfiguration = @{
        TagSet = @(
            @{
                Key = "App"
                Value = "Aura"
            },
            @{
                Key = "Stack"
                Value = $StackName
            },
            @{
                Key = "Purpose"
                Value = $Purpose
            }
        )
    } | ConvertTo-Json -Depth 6 -Compress
    $taggingFile = Join-Path $env:TEMP "$BucketName-tagging.json"
    $taggingConfiguration | Set-Content -LiteralPath $taggingFile -Encoding ascii

    aws s3api put-public-access-block `
        --bucket $BucketName `
        --public-access-block-configuration "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true" | Out-Null

    aws s3api put-bucket-encryption `
        --bucket $BucketName `
        --server-side-encryption-configuration "file://$encryptionFile" | Out-Null

    aws s3api put-bucket-versioning `
        --bucket $BucketName `
        --versioning-configuration Status=Enabled | Out-Null

    aws s3api put-bucket-tagging `
        --bucket $BucketName `
        --tagging "file://$taggingFile" | Out-Null

    if (-not [string]::IsNullOrWhiteSpace($LifecycleConfigurationJson)) {
        $lifecycleFile = Join-Path $env:TEMP "$BucketName-lifecycle.json"
        $LifecycleConfigurationJson | Set-Content -LiteralPath $lifecycleFile -Encoding ascii
        aws s3api put-bucket-lifecycle-configuration `
            --bucket $BucketName `
            --lifecycle-configuration "file://$lifecycleFile" | Out-Null
    }
}

function Resolve-InstanceArchitecture {
    param([string]$Region, [string]$ResolvedInstanceType)

    $architecture = aws ec2 describe-instance-types `
        --region $Region `
        --instance-types $ResolvedInstanceType `
        --query "InstanceTypes[0].ProcessorInfo.SupportedArchitectures[0]" `
        --output text

    if ([string]::IsNullOrWhiteSpace($architecture) -or $architecture -eq "None") {
        throw "Could not resolve architecture for instance type '$ResolvedInstanceType'."
    }

    return $architecture
}

function Resolve-AmiId {
    param([string]$Architecture)

    switch ($Architecture) {
        "arm64" {
            return "resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
        }
        "x86_64" {
            return "resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
        }
        default {
            throw "Unsupported architecture '$Architecture'."
        }
    }
}

function Ensure-InstanceRole {
    param(
        [string]$RoleName,
        [string]$ProfileName,
        [string]$Region,
        [string]$AccountId,
        [string]$ParameterPrefix,
        [string]$DeployBucket,
        [string]$MediaBucket,
        [string]$FieldEncryptionKmsKeyArn
    )

    $trustPolicy = @{
        Version = "2012-10-17"
        Statement = @(
            @{
                Effect = "Allow"
                Principal = @{
                    Service = "ec2.amazonaws.com"
                }
                Action = "sts:AssumeRole"
            }
        )
    } | ConvertTo-Json -Depth 6
    $trustPolicyFile = Join-Path $env:TEMP "$RoleName-trust.json"
    $trustPolicy | Set-Content -LiteralPath $trustPolicyFile -Encoding ascii

    $null = aws iam get-role --role-name $RoleName 2>$null
    $roleExists = ($LASTEXITCODE -eq 0)

    if (-not $roleExists) {
        aws iam create-role `
            --role-name $RoleName `
            --assume-role-policy-document "file://$trustPolicyFile" | Out-Null
    }

    aws iam attach-role-policy `
        --role-name $RoleName `
        --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore | Out-Null

    $normalizedParameterPrefix = $ParameterPrefix.TrimEnd('/')
    $parameterStoreResourceArns = @(
        "arn:aws:ssm:${Region}:${AccountId}:parameter$normalizedParameterPrefix",
        "arn:aws:ssm:${Region}:${AccountId}:parameter$normalizedParameterPrefix/*"
    )
    # Prefer the exact field-encryption CMK. The key/* fallback keeps existing
    # bootstraps working when the key is not passed but is still account-local.
    $fieldEncryptionKmsResource = if ([string]::IsNullOrWhiteSpace($FieldEncryptionKmsKeyArn)) {
        "arn:aws:kms:${Region}:${AccountId}:key/*"
    } else {
        $FieldEncryptionKmsKeyArn
    }

    $policyDocument = @{
        Version = "2012-10-17"
        Statement = @(
            @{
                Sid = "ParameterStoreRuntime"
                Effect = "Allow"
                Action = @(
                    "ssm:GetParameter",
                    "ssm:GetParameters",
                    "ssm:GetParametersByPath"
                )
                Resource = $parameterStoreResourceArns
            },
            @{
                # The first boot persists the KMS-wrapped DEK so later boots
                # recover the same key. Only this one parameter is writable.
                Sid = "PersistWrappedFieldEncryptionDek"
                Effect = "Allow"
                Action = @(
                    "ssm:PutParameter"
                )
                Resource = "arn:aws:ssm:${Region}:${AccountId}:parameter$normalizedParameterPrefix/FIELD_ENCRYPTION_WRAPPED_DEK"
            },
            @{
                Sid = "FieldEncryptionKms"
                Effect = "Allow"
                Action = @(
                    "kms:Decrypt",
                    "kms:GenerateDataKey"
                )
                Resource = $fieldEncryptionKmsResource
            },
            @{
                # SecureString reads/writes go through SSM, so restrict KMS use
                # to that service rather than granting direct key access.
                Sid = "SsmSecureStringKms"
                Effect = "Allow"
                Action = @(
                    "kms:Decrypt",
                    "kms:Encrypt",
                    "kms:GenerateDataKey"
                )
                Resource = "arn:aws:kms:${Region}:${AccountId}:key/*"
                Condition = @{
                    StringEquals = @{
                        "kms:ViaService" = "ssm.${Region}.amazonaws.com"
                    }
                }
            },
            @{
                Sid = "DeployArtifacts"
                Effect = "Allow"
                Action = @(
                    "s3:GetObject",
                    "s3:ListBucket"
                )
                Resource = @(
                    "arn:aws:s3:::$DeployBucket",
                    "arn:aws:s3:::$DeployBucket/*"
                )
            },
            @{
                Sid = "ReviewMedia"
                Effect = "Allow"
                Action = @(
                    "s3:AbortMultipartUpload",
                    "s3:GetObject",
                    "s3:ListBucket",
                    "s3:PutObject"
                )
                Resource = @(
                    "arn:aws:s3:::$MediaBucket",
                    "arn:aws:s3:::$MediaBucket/*"
                )
            }
        )
    } | ConvertTo-Json -Depth 8
    $policyFile = Join-Path $env:TEMP "$RoleName-inline.json"
    $policyDocument | Set-Content -LiteralPath $policyFile -Encoding ascii

    aws iam put-role-policy `
        --role-name $RoleName `
        --policy-name "$RoleName-inline" `
        --policy-document "file://$policyFile" | Out-Null

    $null = aws iam get-instance-profile --instance-profile-name $ProfileName 2>$null
    $profileExists = ($LASTEXITCODE -eq 0)

    if (-not $profileExists) {
        aws iam create-instance-profile --instance-profile-name $ProfileName | Out-Null
        Start-Sleep -Seconds 5
    }

    $existingProfileRole = aws iam get-instance-profile `
        --instance-profile-name $ProfileName `
        --query "InstanceProfile.Roles[?RoleName=='$RoleName'] | [0].RoleName" `
        --output text

    if ([string]::IsNullOrWhiteSpace($existingProfileRole) -or $existingProfileRole -eq "None") {
        aws iam add-role-to-instance-profile `
            --instance-profile-name $ProfileName `
            --role-name $RoleName 2>$null | Out-Null
    }
}

Require-Command -Name "aws"
Require-Command -Name "node"
$script:AwsCliPath = (Get-Command aws -CommandType Application -ErrorAction Stop).Source
Set-Alias -Name aws -Value Invoke-AwsChecked -Scope Script

$awsAccountId = aws sts get-caller-identity `
    --region $AwsRegion `
    --query Account `
    --output text

if ($awsAccountId -notmatch '^\d{12}$') {
    throw "Could not resolve the current AWS account ID."
}

$resolvedVpcId = if ([string]::IsNullOrWhiteSpace($VpcId)) {
    aws ec2 describe-vpcs `
        --region $AwsRegion `
        --filters Name=isDefault,Values=true `
        --query "Vpcs[0].VpcId" `
        --output text
} else {
    $VpcId
}

if ([string]::IsNullOrWhiteSpace($resolvedVpcId) -or $resolvedVpcId -eq "None") {
    throw "Could not resolve a default VPC. Pass -VpcId explicitly."
}

$resolvedSubnetId = if ([string]::IsNullOrWhiteSpace($SubnetId)) {
    aws ec2 describe-subnets `
        --region $AwsRegion `
        --filters Name=default-for-az,Values=true Name=vpc-id,Values=$resolvedVpcId `
        --query "Subnets[0].SubnetId" `
        --output text
} else {
    $SubnetId
}

if ([string]::IsNullOrWhiteSpace($resolvedSubnetId) -or $resolvedSubnetId -eq "None") {
    throw "Could not resolve a default subnet. Pass -SubnetId explicitly."
}

$securityGroupName = "$StackPrefix-backend-sg"
$existingSecurityGroupId = aws ec2 describe-security-groups `
    --region $AwsRegion `
    --filters Name=group-name,Values=$securityGroupName Name=vpc-id,Values=$resolvedVpcId `
    --query "SecurityGroups[0].GroupId" `
    --output text

$securityGroupId = if ([string]::IsNullOrWhiteSpace($existingSecurityGroupId) -or $existingSecurityGroupId -eq "None") {
    aws ec2 create-security-group `
        --region $AwsRegion `
        --group-name $securityGroupName `
        --description "Aura backend EC2 security group" `
        --vpc-id $resolvedVpcId `
        --query "GroupId" `
        --output text
} else {
    $existingSecurityGroupId
}

# Tag the group itself, not only the instances behind it. Environment scoping
# in IAM and operational guardrails depends on this key being present.
aws ec2 create-tags `
    --region $AwsRegion `
    --resources $securityGroupId `
    --tags "Key=Name,Value=$securityGroupName" "Key=App,Value=Aura" "Key=Role,Value=backend" "Key=Environment,Value=production" "Key=ManagedBy,Value=codex-aws-bootstrap" | Out-Null

try {
    $ingressPermissions = "[{""IpProtocol"":""tcp"",""FromPort"":80,""ToPort"":80,""IpRanges"":[{""CidrIp"":""$AllowedIpv4Cidr""}]},{""IpProtocol"":""tcp"",""FromPort"":443,""ToPort"":443,""IpRanges"":[{""CidrIp"":""$AllowedIpv4Cidr""}]}]"
    $ingressFile = Join-Path $env:TEMP "$securityGroupName-ingress.json"
    $ingressPermissions | Set-Content -LiteralPath $ingressFile -Encoding ascii
    aws ec2 authorize-security-group-ingress `
        --region $AwsRegion `
        --group-id $securityGroupId `
        --ip-permissions "file://$ingressFile" | Out-Null
} catch {
}

try {
    $legacyIngressPermissions = "[{""IpProtocol"":""tcp"",""FromPort"":5000,""ToPort"":5000,""IpRanges"":[{""CidrIp"":""0.0.0.0/0""}]}]"
    $legacyIngressFile = Join-Path $env:TEMP "$securityGroupName-legacy-ingress.json"
    $legacyIngressPermissions | Set-Content -LiteralPath $legacyIngressFile -Encoding ascii
    aws ec2 revoke-security-group-ingress `
        --region $AwsRegion `
        --group-id $securityGroupId `
        --ip-permissions "file://$legacyIngressFile" | Out-Null
} catch {
}

Ensure-Bucket -BucketName $DeployBucketName -Region $AwsRegion
Ensure-Bucket -BucketName $MediaBucketName -Region $AwsRegion

$deployLifecycle = @{
    Rules = @(
        @{
            ID = "ExpireDeployArtifacts"
            Status = "Enabled"
            Filter = @{
                Prefix = "releases/"
            }
            Expiration = @{
                Days = 14
            }
            NoncurrentVersionExpiration = @{
                NoncurrentDays = 14
            }
            AbortIncompleteMultipartUpload = @{
                DaysAfterInitiation = 1
            }
        }
    )
} | ConvertTo-Json -Depth 8 -Compress
$mediaLifecycle = @{
    Rules = @(
        @{
            ID = "AbortIncompleteUploads"
            Status = "Enabled"
            Filter = @{
                Prefix = ""
            }
            NoncurrentVersionExpiration = @{
                NoncurrentDays = 30
            }
            AbortIncompleteMultipartUpload = @{
                DaysAfterInitiation = 1
            }
        }
    )
} | ConvertTo-Json -Depth 8 -Compress
Configure-BucketDefaults -BucketName $DeployBucketName -StackName $StackPrefix -Purpose "deploy-artifacts" -LifecycleConfigurationJson $deployLifecycle -Region $AwsRegion -ExpectedBucketOwner $awsAccountId
Configure-BucketDefaults -BucketName $MediaBucketName -StackName $StackPrefix -Purpose "review-media" -LifecycleConfigurationJson $mediaLifecycle -Region $AwsRegion -ExpectedBucketOwner $awsAccountId

$roleName = "$StackPrefix-backend-ec2-role"
$profileName = "$StackPrefix-backend-ec2-profile"
Ensure-InstanceRole `
    -RoleName $roleName `
    -ProfileName $profileName `
    -Region $AwsRegion `
    -AccountId $awsAccountId `
    -ParameterPrefix $ParameterStorePathPrefix `
    -DeployBucket $DeployBucketName `
    -MediaBucket $MediaBucketName `
    -FieldEncryptionKmsKeyArn $FieldEncryptionKmsKeyArn

$userDataTemplatePath = Join-Path $PSScriptRoot "bootstrap-instance-user-data.sh"
$userData = Get-Content -LiteralPath $userDataTemplatePath -Raw
$userData = $userData.Replace("AWS_REGION=ap-south-1", "AWS_REGION=$AwsRegion")
$userData = $userData.Replace("AWS_PARAMETER_STORE_PATH_PREFIX=/aura/prod", "AWS_PARAMETER_STORE_PATH_PREFIX=$ParameterStorePathPrefix")
$userData = $userData.Replace("AWS_S3_REVIEW_BUCKET=replace-with-your-media-bucket", "AWS_S3_REVIEW_BUCKET=$MediaBucketName")
# Strict CORS: keep every canonical hosted lane from the template and merge in
# the deployment-specific origins supplied as parameters.
$templateCorsLine = ($userData | Select-String -Pattern '^CORS_ORIGIN=(.+)$').Matches[0].Groups[1].Value
$frontendOrigins = @(
    ($templateCorsLine -split ','),
    @($FrontendOrigin, $SecondaryFrontendOrigin, $AwsFrontendOrigin)
) | ForEach-Object { $_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique
$frontendOriginList = [string]::Join(',', $frontendOrigins)
$userData = $userData -replace '(?m)^CORS_ORIGIN=.+$', "CORS_ORIGIN=$frontendOriginList"
$frontendOriginUri = [uri]$FrontendOrigin
if ($frontendOriginUri.Scheme -ne 'https' -or $frontendOriginUri.AbsolutePath -ne '/') {
    throw "FrontendOrigin must be an https origin without a path: $FrontendOrigin"
}
$frontendOriginValue = $frontendOriginUri.GetLeftPart([System.UriPartial]::Authority)
$userData = $userData -replace '(?m)^APP_PUBLIC_URL=.+$', "APP_PUBLIC_URL=$frontendOriginValue"
# Production passkeys bind to the canonical storefront origin/RP ID.
$userData = $userData -replace '(?m)^AUTH_WEBAUTHN_ORIGIN=.+$', "AUTH_WEBAUTHN_ORIGIN=$frontendOriginValue"
$userData = $userData -replace '(?m)^AUTH_WEBAUTHN_RP_ID=.+$', "AUTH_WEBAUTHN_RP_ID=$($frontendOriginUri.Host.ToLowerInvariant())"
$userDataFile = Join-Path $env:TEMP "$StackPrefix-backend-user-data.sh"
$userData | Set-Content -LiteralPath $userDataFile -Encoding ascii

$existingInstanceId = aws ec2 describe-instances `
    --region $AwsRegion `
    --filters Name=tag:Name,Values=$InstanceTagName Name=instance-state-name,Values=pending,running,stopping,stopped `
    --query "Reservations | sort_by(@,&Instances[0].LaunchTime)[-1].Instances[0].InstanceId" `
    --output text

if (-not [string]::IsNullOrWhiteSpace($existingInstanceId) -and $existingInstanceId -ne "None") {
    $existingState = aws ec2 describe-instances `
        --region $AwsRegion `
        --instance-ids $existingInstanceId `
        --query "Reservations[0].Instances[0].State.Name" `
        --output text

    if ($existingState -eq "stopped") {
        aws ec2 start-instances `
            --region $AwsRegion `
            --instance-ids $existingInstanceId | Out-Null
    }

    Write-Host "Reusing existing backend instance."
    Write-Host "InstanceId: $existingInstanceId"
    Write-Host "Deploy bucket: $DeployBucketName"
    Write-Host "Media bucket: $MediaBucketName"
    Write-Host "Security group: $securityGroupId"
    exit 0
}

$instanceArchitecture = Resolve-InstanceArchitecture -Region $AwsRegion -ResolvedInstanceType $InstanceType
$amiId = Resolve-AmiId -Architecture $instanceArchitecture
$rootBlockDeviceMappings = "[{""DeviceName"":""/dev/xvda"",""Ebs"":{""VolumeSize"":$RootVolumeSizeGiB,""VolumeType"":""gp3"",""Encrypted"":true,""DeleteOnTermination"":true}}]"
$rootBlockDeviceFile = Join-Path $env:TEMP "$StackPrefix-root-volume.json"
$rootBlockDeviceMappings | Set-Content -LiteralPath $rootBlockDeviceFile -Encoding ascii

$instanceId = aws ec2 run-instances `
    --region $AwsRegion `
    --image-id $amiId `
    --instance-type $InstanceType `
    --iam-instance-profile "Name=$profileName" `
    --security-group-ids $securityGroupId `
    --subnet-id $resolvedSubnetId `
    --block-device-mappings "file://$rootBlockDeviceFile" `
    --metadata-options "HttpTokens=required,HttpEndpoint=enabled" `
    --tag-specifications `
        "ResourceType=instance,Tags=[{Key=Name,Value=$InstanceTagName},{Key=App,Value=Aura},{Key=Role,Value=backend},{Key=Architecture,Value=$instanceArchitecture},{Key=Environment,Value=production},{Key=ManagedBy,Value=codex-aws-bootstrap},{Key=CostProfile,Value=free-plan}]" `
        "ResourceType=volume,Tags=[{Key=Name,Value=$InstanceTagName-root},{Key=App,Value=Aura},{Key=Role,Value=backend},{Key=Environment,Value=production},{Key=ManagedBy,Value=codex-aws-bootstrap},{Key=CostProfile,Value=free-plan}]" `
    --user-data "file://$userDataFile" `
    --query "Instances[0].InstanceId" `
    --output text

if ([string]::IsNullOrWhiteSpace($instanceId) -or $instanceId -eq "None") {
    throw "EC2 instance launch did not return an instance ID."
}

Write-Host "EC2 backend bootstrap launched."
Write-Host "InstanceId: $instanceId"
Write-Host "Architecture: $instanceArchitecture"
Write-Host "Deploy bucket: $DeployBucketName"
Write-Host "Media bucket: $MediaBucketName"
Write-Host "Security group: $securityGroupId"
Write-Host "Edit /opt/aura/shared/base.env on the instance once SSM comes online."
