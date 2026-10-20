import {setEnv} from '../harness';
setEnv({AUTH_SECRET:"whatsapp-test-auth-secret-not-production",USE_STUB_PROVIDERS:'false',WHATSAPP_PROVIDER:'meta',WHATSAPP_PHONE_ID:'test-phone-id',WHATSAPP_PHONE_NUMBER_ID:undefined,WHATSAPP_BUSINESS_PHONE_NUMBER_ID:undefined,WHATSAPP_APP_SECRET:'test-wa-secret',KMS_PROVIDER:'local',KMS_KEY_ID:'wa-contract-encryption'});
