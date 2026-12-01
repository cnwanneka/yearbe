
-- YEARBE BED SHEET OPENING STOCK
-- Single fitted bedsheets: 48
-- Double fitted bedsheets: 53
--
-- This script may only initialise empty stock.
-- It must not overwrite existing sales or reservations.

BEGIN;

DO $$
DECLARE
    updated_count INTEGER;
BEGIN

    -- Require both inventory records to exist.
    IF (
        SELECT COUNT(*)
        FROM yearbe_bedsheet_stock
    ) <> 2 THEN
        RAISE EXCEPTION
            'Expected exactly two bedsheet stock records';
    END IF;

    -- Prevent overwriting existing inventory activity.
    IF EXISTS (
        SELECT 1
        FROM yearbe_bedsheet_stock
        WHERE available <> 0
           OR reserved <> 0
           OR sold <> 0
    ) THEN
        RAISE EXCEPTION
            'Opening stock already configured or modified';
    END IF;

    -- Existing reservations require manual reconciliation.
    IF EXISTS (
        SELECT 1
        FROM yearbe_bedsheet_stock_reservations
    ) THEN
        RAISE EXCEPTION
            'Existing reservations require review';
    END IF;

    -- Initialise verified physical quantities.
    UPDATE yearbe_bedsheet_stock
    SET
        available = CASE product_title
            WHEN 'White Fitted Single Bedsheet'
                THEN 48
            WHEN 'White Fitted Double Bedsheet'
                THEN 53
        END,
        updated_at = NOW()
    WHERE product_title IN (
        'White Fitted Single Bedsheet',
        'White Fitted Double Bedsheet'
    );

    GET DIAGNOSTICS updated_count = ROW_COUNT;

    IF updated_count <> 2 THEN
        RAISE EXCEPTION
            'Stock update incomplete';
    END IF;

END;
$$;

COMMIT;

-- Display current quantities.
SELECT
    product_title,
    available,
    reserved,
    sold
FROM yearbe_bedsheet_stock
ORDER BY product_title;
