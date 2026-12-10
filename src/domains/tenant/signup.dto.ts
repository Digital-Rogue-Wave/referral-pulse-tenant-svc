import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsString, IsUrl, MaxLength } from 'class-validator';

/** v5.3 API §2 `POST /v1/signup`: work email, password, company name and website URL — nothing else, and no card. */
export class SignupDto {
    @ApiProperty({ example: 'owner@acme.com' })
    @IsEmail()
    @MaxLength(320)
    email!: string;

    @ApiProperty({ description: 'Checked against the Kratos password policy' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(256)
    password!: string;

    @ApiProperty({ example: 'Acme' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(255)
    companyName!: string;

    @ApiProperty({ example: 'https://acme.com', description: 'Pre-fills the first "New campaign" (website analysis)' })
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    @MaxLength(2048)
    websiteUrl!: string;
}
