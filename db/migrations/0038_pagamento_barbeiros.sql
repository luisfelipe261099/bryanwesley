-- Pedido do Bryan: no fim do mês ele paga a comissão dos barbeiros e quer
-- registrar o pagamento no sistema, para o saldo de cada um zerar.
-- Saldo a pagar = comissões lançadas − pagamentos registrados aqui.
CREATE TABLE IF NOT EXISTS `barber_payouts` (
  `id` int AUTO_INCREMENT PRIMARY KEY NOT NULL,
  `barber_id` int NOT NULL,
  `amount_cents` int NOT NULL,
  `note` varchar(160),
  `paid_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `created_by` int,
  CONSTRAINT `barber_payouts_barber_fk` FOREIGN KEY (`barber_id`) REFERENCES `barbers`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `barber_payouts_barber_idx` ON `barber_payouts` (`barber_id`);
