import { Command } from "commander";
import { infrastructureStatus, cleanupInfrastructure } from "../deploy/infrastructure-commands.js";
import { resumeManagedDeployment } from "../deploy/managed-resume.js";
import { stopLocalKubernetes } from "../deploy/kubernetes-local.js";
import { cloudFunds } from "../ui/cloud-funds.js";

export function registerInfrastructureCommands(program: Command): void {
  program.command("kubernetes-stop").argument("<jobId>", "UUID локального Kubernetes-приложения")
    .description("Удалить тестовый Kubernetes-кластер вместе с его данными")
    .action(async (jobId: string) => { await stopLocalKubernetes(jobId); console.log("Тестовый кластер удалён вместе с данными."); });

  program.command('infrastructure-status').argument('<jobId>','UUID задания VM/PostgreSQL')
    .description('Сверить состояние VM и БД с Cloud.ru')
    .action(async(jobId:string)=>{console.log(JSON.stringify(await infrastructureStatus(jobId),null,2));});
  program.command('infrastructure-cleanup').argument('<jobId>','UUID задания VM/PostgreSQL')
    .description('Удалить VM приложения с проверенными диском и IP, сохранив PostgreSQL')
    .action(async(jobId:string)=>{console.log(JSON.stringify(await cleanupInfrastructure(jobId),null,2));});
  program.command('infrastructure-resume').argument('<jobId>','UUID задания VM/PostgreSQL')
    .option("--available-rub <rub>", "Доступный остаток Cloud.ru для восстановления в рублях")
    .option('--runtime-env-file <file>','JSON с runtime-переменными для повторного подключения')
    .option('--yes','Подтвердить показанную актуальную смету восстановления')
    .description('Продолжить задание с теми же облачными ресурсами')
    .action(async(jobId:string,options:{runtimeEnvFile?:string;yes?:boolean;availableRub?:string})=>{
      const checkFunds = options.yes ? await cloudFunds(options.availableRub) : undefined;
      const result=await resumeManagedDeployment(jobId,async(review)=>{
        console.error(JSON.stringify(review,null,2));
        await checkFunds?.((review.periodKopecks ?? review.monthlyKopecks) + review.oneTimeKopecks, review.periodHours ?? 744);
        if(!options.yes)console.error('Для подтверждения восстановления передайте --yes.');
        return options.yes===true;
      },options.runtimeEnvFile);
      console.log(JSON.stringify(result,null,2));
    });
}
