-- Pedido do Bryan: no mês de 5 semanas o mensalista usa os 4 atendimentos
-- do plano e a 5ª semana sai avulsa. Este é o desconto (%) que o mensalista
-- tem nesse avulso. 0 = preço normal.
ALTER TABLE `settings` ADD `member_extra_discount_pct` int NOT NULL DEFAULT 0;
